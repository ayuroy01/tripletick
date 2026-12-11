// Task 04: broadcasts that never double-send.
import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';

process.env.TT_SECRET_KEY = 'test-key';
const { createApp } = await import('../src/app.ts');
const { all, get, insert, openDb, run, setSetting } = await import('../src/db.ts');
const { broadcastStats, launch, recoverBroadcasts, tickBroadcasts } = await import('../src/broadcasts.ts');
const { receiveInbound } = await import('../src/messaging.ts');
const { tick } = await import('../src/scheduler.ts');
const { seedDemo } = await import('../src/seed.ts');

let app: Awaited<ReturnType<typeof createApp>>;
let channel: number;
let template: number;

const login = async (email: string) => (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'tripletick' } })).headers['set-cookie'] as string;
const api = (cookie: string, method: any, url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });

function contacts(n: number) {
  return Array.from({ length: n }, (_, i) => insert("INSERT INTO contacts(name, phone, opted_in, created_at) VALUES(?, ?, 1, 0)", `C${i}`, `+1555010${String(i).padStart(2, '0')}`));
}
function broadcast(segmentId: number | null = null) {
  const id = insert("INSERT INTO broadcasts(name, template_id, channel_id, segment_id, status, created_at) VALUES('b', ?, ?, ?, 'draft', 0)", template, channel, segmentId);
  launch(id);
  return id;
}
const recipients = (b: number) => all<any>('SELECT r.*, k.name FROM broadcast_recipients r JOIN contacts k ON k.id = r.contact_id WHERE r.broadcast_id = ? ORDER BY r.id', b);
const states = (b: number) => recipients(b).map((r) => r.state);
const outbound = () => get<any>("SELECT COUNT(*) n FROM messages WHERE direction = 'out' AND via = 'broadcast'").n;
const failedBubbles = () => get<any>("SELECT COUNT(*) n FROM messages WHERE status = 'failed'").n;
const ok = (id = 'wamid.x') => new Response(JSON.stringify({ messages: [{ id }] }));
const metaError = (status: number, code: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: { code, message: `Meta said ${code}` } }), { status, headers });

/** Replaces fetch. The handler sees every template send, and its return value is the reply. */
function metaApi(handler: (n: number) => Response | Promise<Response>) {
  let n = 0;
  const m = mock.method(globalThis, 'fetch', async () => handler(++n));
  return { calls: () => n, restore: () => m.mock.restore() };
}

beforeEach(async () => {
  openDb(':memory:');
  seedDemo();
  app = await createApp();
  channel = insert("INSERT INTO channels(type, name, config, created_at) VALUES('whatsapp_cloud', 'WA', ?, 0)", JSON.stringify({ phoneNumberId: '1', accessToken: 't', appSecret: 's' }));
  template = get<any>("SELECT id FROM templates WHERE status = 'APPROVED' AND category = 'MARKETING' LIMIT 1").id;
  run('DELETE FROM contacts WHERE id NOT IN (SELECT 0)'); // start from nobody
});

describe('at most once', () => {
  it("doesn't resend a customer whose send was interrupted by a crash", async () => {
    const [a] = contacts(1);
    const b = broadcast();
    const fetchApi = metaApi(() => ok());
    try {
      // The process died after the send call but before the row was updated.
      run("UPDATE broadcast_recipients SET state = 'sending' WHERE contact_id = ?", a);
      recoverBroadcasts();
      assert.deepEqual(states(b), ['unknown']);
      await tickBroadcasts();
      assert.equal(fetchApi.calls(), 0);
    } finally { fetchApi.restore(); }
    assert.equal(broadcastStats(b).unknown, 1);
  });

  it('gives one delivered message and no failed bubble after a rate limit', async () => {
    contacts(1);
    const b = broadcast();
    const fetchApi = metaApi((n) => (n === 1 ? metaError(400, 130429, { 'retry-after': '1' }) : ok('wamid.ok')));
    try {
      await tickBroadcasts();
      assert.deepEqual(states(b), ['pending']);
      assert.equal(recipients(b)[0].attempts, 1);
      assert.equal(failedBubbles(), 0, 'the failed attempt left no bubble');
      assert.equal(get<any>('SELECT status FROM broadcasts WHERE id = ?', b).status, 'sending');
      await tickBroadcasts();
      assert.equal(fetchApi.calls(), 1, 'the whole broadcast waits until the retry time');
      run('UPDATE broadcast_recipients SET next_at = 0');
      run('UPDATE broadcasts SET hold_until = 0');
      await tickBroadcasts();
    } finally { fetchApi.restore(); }
    assert.deepEqual(states(b), ['sent']);
    assert.equal(outbound(), 1);
    assert.equal(failedBubbles(), 0);
    assert.equal(get<any>('SELECT status FROM broadcasts WHERE id = ?', b).status, 'done');
  });

  it('fails a recipient for good after five rate limits', async () => {
    contacts(1);
    const b = broadcast();
    const fetchApi = metaApi(() => metaError(429, 130429));
    try {
      for (let i = 0; i < 5; i++) {
        await tickBroadcasts();
        run('UPDATE broadcast_recipients SET next_at = 0');
        run('UPDATE broadcasts SET hold_until = 0');
      }
    } finally { fetchApi.restore(); }
    assert.deepEqual(states(b), ['failed']);
    assert.match(recipients(b)[0].reason, /Too many messages at once/);
  });

  it('marks a timeout unknown and never resends it', async () => {
    contacts(1);
    const b = broadcast();
    const fetchApi = metaApi(() => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); });
    try {
      await tickBroadcasts();
      assert.deepEqual(states(b), ['unknown']);
      await tickBroadcasts();
      await tickBroadcasts();
      assert.equal(fetchApi.calls(), 1);
    } finally { fetchApi.restore(); }
    assert.equal(get<any>('SELECT status FROM broadcasts WHERE id = ?', b).status, 'done');
  });

  it('marks an HTTP 5xx unknown, and any other Meta error failed with its message', async () => {
    contacts(2);
    const b = broadcast();
    const fetchApi = metaApi((n) => (n === 1 ? metaError(503, 2) : metaError(400, 131026)));
    try { await tickBroadcasts(); } finally { fetchApi.restore(); }
    assert.deepEqual(states(b).sort(), ['failed', 'unknown']);
    assert.match(recipients(b).find((r) => r.state === 'failed').reason, /could not be delivered/);
  });

  it('respects a STOP that arrives mid-broadcast', async () => {
    setSetting('broadcast_rate_per_tick', 1);
    const [, second] = contacts(2);
    const b = broadcast();
    const templates: any[] = [];
    const spy = mock.method(globalThis, 'fetch', async (_u: any, init: any) => { const body = JSON.parse(init.body); if (body.type === 'template') templates.push(body); return ok(`wamid.${templates.length}${Math.random()}`); });
    try {
      await tickBroadcasts();
      assert.equal(templates.length, 1);
      await receiveInbound({ channelId: channel, from: get<any>('SELECT phone FROM contacts WHERE id = ?', second).phone, body: 'STOP' });
      await tickBroadcasts();
      await tickBroadcasts();
    } finally { spy.mock.restore(); }
    assert.equal(templates.length, 1, 'nothing more went out');
    assert.deepEqual(states(b), ['sent', 'skipped']);
    assert.equal(recipients(b)[1].reason, 'opted_out');
  });

  it('sends up to five at once and no more', async () => {
    setSetting('broadcast_rate_per_tick', 50);
    contacts(12);
    broadcast();
    let live = 0, peak = 0;
    const fetchApi = metaApi(async () => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5)); live--; return ok(`wamid.${Math.random()}`); });
    try { await tickBroadcasts(); } finally { fetchApi.restore(); }
    assert.equal(fetchApi.calls(), 12);
    assert.ok(peak > 1 && peak <= 5, `peak was ${peak}`);
  });
});

describe('pause and resume', () => {
  it('halts when paused and finishes after resume', async () => {
    setSetting('broadcast_rate_per_tick', 1);
    contacts(3);
    const b = broadcast();
    const admin = await login('demo@tripletick.local');
    const fetchApi = metaApi(() => ok(`wamid.${Math.random()}`));
    try {
      await tickBroadcasts();
      assert.equal((await api(admin, 'POST', `/api/broadcasts/${b}/pause`)).statusCode, 200);
      assert.equal(get<any>('SELECT status FROM broadcasts WHERE id = ?', b).status, 'paused');
      await tickBroadcasts();
      await tickBroadcasts();
      assert.equal(fetchApi.calls(), 1);
      assert.equal((await api(admin, 'POST', `/api/broadcasts/${b}/resume`)).statusCode, 200);
      for (let i = 0; i < 4; i++) await tickBroadcasts();
    } finally { fetchApi.restore(); }
    assert.deepEqual(states(b), ['sent', 'sent', 'sent']);
    assert.equal(get<any>('SELECT status FROM broadcasts WHERE id = ?', b).status, 'done');
  });

  it('can cancel a paused broadcast, and only resumes a paused one', async () => {
    contacts(2);
    const b = broadcast();
    const admin = await login('demo@tripletick.local');
    assert.equal((await api(admin, 'POST', `/api/broadcasts/${b}/resume`)).statusCode, 409);
    await api(admin, 'POST', `/api/broadcasts/${b}/pause`);
    await api(admin, 'POST', `/api/broadcasts/${b}/cancel`);
    assert.equal(get<any>('SELECT status FROM broadcasts WHERE id = ?', b).status, 'cancelled');
    assert.deepEqual(states(b), ['skipped', 'skipped']);
  });

  it("won't let an agent pause a broadcast", async () => {
    contacts(1);
    const b = broadcast();
    assert.equal((await api(await login('noor@tripletick.local'), 'POST', `/api/broadcasts/${b}/pause`)).statusCode, 403);
  });
});

describe('scheduler', () => {
  it('keeps running SLA alerts when the reminder job throws', async () => {
    const [k] = contacts(1);
    const conv = insert("INSERT INTO conversations(contact_id, channel_id, status, first_inbound_at, sla_due_at, created_at) VALUES(?, ?, 'open', 1, 1, 0)", k, channel);
    run('PRAGMA foreign_keys = OFF');
    insert('INSERT INTO reminders(conversation_id, user_id, text, due_at) VALUES(?, ?, ?, 0)', 99999, 1, 'orphan');
    run('PRAGMA foreign_keys = ON');
    const err = mock.method(console, 'error', () => {});
    try { await tick(Date.now()); } finally { err.mock.restore(); }
    assert.equal(get<any>('SELECT sla_breached s FROM conversations WHERE id = ?', conv).s, 1);
  });

  it('still runs broadcasts when tick() is called', async () => {
    contacts(1);
    const b = broadcast();
    const fetchApi = metaApi(() => ok());
    try { await tick(); } finally { fetchApi.restore(); }
    assert.deepEqual(states(b), ['sent']);
  });
});

describe('preview', () => {
  it("matches what launch does, including who is skipped and why", async () => {
    const ids = contacts(5);
    run('UPDATE contacts SET opted_in = 0 WHERE id = ?', ids[0]);
    run('UPDATE contacts SET opted_out_at = 5, opted_in = 0 WHERE id = ?', ids[1]);
    const admin = await login('demo@tripletick.local');
    const res = await api(admin, 'POST', '/api/broadcasts/preview', { templateId: template, channelId: channel });
    assert.equal(res.statusCode, 200, res.body);
    const p = res.json();
    const b = broadcast();
    const got = recipients(b);
    assert.equal(p.total, got.length);
    assert.equal(p.willSend, got.filter((r) => r.state === 'pending').length);
    assert.deepEqual(p.skipped, { no_opt_in: 1, opted_out: 1 });
  });
});

describe('stats', () => {
  it('counts unknown separately in one grouped query', async () => {
    contacts(3);
    const b = broadcast();
    run("UPDATE broadcast_recipients SET state = 'unknown' WHERE id = (SELECT MIN(id) FROM broadcast_recipients)");
    const admin = await login('demo@tripletick.local');
    const list = (await api(admin, 'GET', '/api/broadcasts')).json();
    const mine = list.find((x: any) => x.id === b);
    assert.equal(mine.stats.unknown, 1);
    assert.equal(mine.stats.pending, 2);
    assert.equal(mine.stats.failed, 0);
  });
});
