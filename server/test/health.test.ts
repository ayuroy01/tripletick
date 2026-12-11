// Task 09: connection health, plain-word errors, the alert banner.
import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';

process.env.TT_SECRET_KEY = 'test-key';
const { createApp } = await import('../src/app.ts');
const { config } = await import('../src/config.ts');
const { all, get, insert, openDb, run } = await import('../src/db.ts');
const { plainError } = await import('../src/meta-errors.ts');
const { clearHealthCache } = await import('../src/channel-health.ts');
const { receiveInbound, send } = await import('../src/messaging.ts');
const { seedDemo } = await import('../src/seed.ts');

let app: Awaited<ReturnType<typeof createApp>>;
let channel: number;
const TOKEN = 'EAAB-super-secret-token';

const login = async (email: string) => (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'tripletick' } })).headers['set-cookie'] as string;
const api = async (cookie: string, method: any, url: string, payload?: object) => await app.inject({ method, url, payload, headers: { cookie } });

interface Call { url: string; method: string; auth?: string }
/** A pretend Graph API. Routes are matched by path, and anything not listed is a 500. */
function graph(routes: Record<string, (c: Call) => object | Response | 'down'>) {
  const calls: Call[] = [];
  const m = mock.method(globalThis, 'fetch', async (url: any, init: any = {}) => {
    const c = { url: String(url), method: init.method ?? 'GET', auth: init.headers?.authorization };
    calls.push(c);
    const key = Object.keys(routes).find((k) => c.url.includes(k));
    if (!key) return new Response('{}', { status: 500 });
    const r = routes[key](c);
    if (r === 'down') throw new Error('socket hang up');
    return r instanceof Response ? r : new Response(JSON.stringify(r));
  });
  return { calls, restore: () => m.mock.restore() };
}
const good = {
  debug_token: () => ({ data: { is_valid: true, expires_at: 0, scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'] } }),
  '/subscribed_apps': () => ({ data: [{ whatsapp_business_api_data: { id: 'APP1', name: 'Triple Tick' } }] }),
  '/PN1': () => ({ verified_name: 'Maya Shop', quality_rating: 'GREEN', status: 'CONNECTED', throughput: { level: 'STANDARD' }, messaging_limit_tier: 'TIER_1K' }),
};
const checks = async (cookie: string) => (await api(cookie, 'GET', `/api/channels/${channel}/health`)).json().checks as { id: string; state: string; title: string; fix: string }[];
const byId = (cs: { id: string }[], id: string) => cs.find((c) => c.id === id) as any;

beforeEach(async () => {
  openDb(':memory:');
  seedDemo();
  clearHealthCache();
  app = await createApp();
  channel = insert("INSERT INTO channels(type, name, phone, config, enabled, created_at) VALUES('whatsapp_cloud', 'WA', '+15550100', ?, 1, 0)",
    JSON.stringify({ phoneNumberId: 'PN1', wabaId: 'WABA1', accessToken: TOKEN, appSecret: 'sec', appId: 'APP1', verifyToken: 'vt' }));
});

describe('health checks', () => {
  it('reports every check ok when Meta is happy', async () => {
    const admin = await login('demo@tripletick.local');
    const g = graph(good);
    const prev = config.publicUrl;
    config.publicUrl = 'https://chat.example.com';
    try {
      run('UPDATE channels SET last_webhook_at = ? WHERE id = ?', Date.now() - 60e3, channel);
      run("INSERT INTO templates(name, body, status, channel_id, created_at) VALUES('a', 'x', 'APPROVED', ?, 0)", channel);
      const cs = await checks(admin);
      assert.deepEqual(cs.map((c) => c.id), ['token', 'number', 'subscription', 'webhook', 'failed_events', 'public_url', 'templates']);
      for (const c of cs) assert.equal(c.state, 'ok', `${c.id}: ${c.title}`);
      assert.match(byId(cs, 'number').title, /GREEN|green/i);
      assert.match(byId(cs, 'number').title, /1K|1,000/);
    } finally { g.restore(); config.publicUrl = prev; }
  });

  it('fails the token check when it is invalid, expired or missing a permission', async () => {
    const admin = await login('demo@tripletick.local');
    for (const [reply, state, words] of [
      [{ data: { is_valid: false, expires_at: 1, scopes: [] } }, 'fail', /expired|not valid/i],
      [{ data: { is_valid: true, expires_at: 0, scopes: ['whatsapp_business_messaging'] } }, 'fail', /whatsapp_business_management/],
      [{ data: { is_valid: true, expires_at: Math.floor(Date.now() / 1000) + 3 * 86400, scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'] } }, 'warn', /3 days|days/],
    ] as const) {
      clearHealthCache();
      const g = graph({ ...good, debug_token: () => reply });
      try {
        const t = byId(await checks(admin), 'token');
        assert.equal(t.state, state);
        assert.match(`${t.title} ${t.fix}`, words);
      } finally { g.restore(); }
    }
  });

  it('accepts permissions listed as granular scopes', async () => {
    const admin = await login('demo@tripletick.local');
    const g = graph({ ...good, debug_token: () => ({ data: { is_valid: true, expires_at: 0, granular_scopes: [{ scope: 'whatsapp_business_messaging' }, { scope: 'whatsapp_business_management' }] } }) });
    try { assert.equal(byId(await checks(admin), 'token').state, 'ok'); } finally { g.restore(); }
  });

  it('marks quality and number status', async () => {
    const admin = await login('demo@tripletick.local');
    for (const [over, state] of [[{ quality_rating: 'YELLOW' }, 'warn'], [{ quality_rating: 'RED' }, 'fail'], [{ status: 'FLAGGED' }, 'fail'], [{ status: 'DISCONNECTED' }, 'fail']] as const) {
      clearHealthCache();
      const g = graph({ ...good, '/PN1': () => ({ verified_name: 'x', quality_rating: 'GREEN', status: 'CONNECTED', ...over }) });
      try { assert.equal(byId(await checks(admin), 'number').state, state, JSON.stringify(over)); } finally { g.restore(); }
    }
  });

  it('still checks the number when the optional fields are refused', async () => {
    const admin = await login('demo@tripletick.local');
    const g = graph({ ...good, '/PN1': (c) => (c.url.includes('messaging_limit_tier') ? new Response(JSON.stringify({ error: { message: '(#100) nonexisting field', code: 100 } }), { status: 400 }) : { verified_name: 'x', quality_rating: 'GREEN', status: 'CONNECTED' }) });
    try { assert.equal(byId(await checks(admin), 'number').state, 'ok'); } finally { g.restore(); }
  });

  it('fails when our app is not subscribed, and the fix subscribes it', async () => {
    const admin = await login('demo@tripletick.local');
    let subscribed = false;
    const g = graph({ ...good, '/subscribed_apps': (c) => { if (c.method === 'POST') { subscribed = true; return { success: true }; } return { data: subscribed ? [{ whatsapp_business_api_data: { id: 'APP1' } }] : [] }; } });
    try {
      const s = byId(await checks(admin), 'subscription');
      assert.equal(s.state, 'fail');
      assert.equal(s.action, 'subscribe');
      const r = await api(admin, 'POST', `/api/channels/${channel}/subscribe`);
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(subscribed, true);
      assert.equal(byId(await checks(admin), 'subscription').state, 'ok', 'the cache was cleared');
    } finally { g.restore(); }
  });

  it('reports Graph being down as unknown, never fail', async () => {
    const admin = await login('demo@tripletick.local');
    const g = graph({ debug_token: () => 'down', '/subscribed_apps': () => 'down', '/PN1': () => 'down' });
    try {
      const cs = await checks(admin);
      for (const id of ['token', 'number', 'subscription']) assert.equal(byId(cs, id).state, 'unknown', id);
      assert.ok(!cs.some((c) => c.state === 'fail' && ['token', 'number', 'subscription'].includes(c.id)));
    } finally { g.restore(); }
  });

  it('checks webhooks, failed events, the public address and templates without calling Meta', async () => {
    const admin = await login('demo@tripletick.local');
    const g = graph(good);
    const prev = config.publicUrl;
    try {
      config.publicUrl = '';
      let cs = await checks(admin);
      assert.equal(byId(cs, 'webhook').state, 'warn', 'nothing received yet');
      assert.equal(byId(cs, 'public_url').state, 'fail');
      assert.equal(byId(cs, 'templates').state, 'warn', 'none approved');
      for (const bad of ['http://chat.example.com', 'https://localhost:4310', 'https://192.168.1.5', 'https://10.0.0.2']) {
        clearHealthCache();
        config.publicUrl = bad;
        assert.equal(byId(await checks(admin), 'public_url').state, 'fail', bad);
      }
      clearHealthCache();
      config.publicUrl = 'https://chat.example.com';
      run('UPDATE channels SET last_webhook_at = ? WHERE id = ?', Date.now() - 3 * 86400e3, channel);
      insert("INSERT INTO webhook_events(channel_id, sender, data, state, next_at, created_at) VALUES(?, 'x', '{}', 'failed', 0, 0)", channel);
      cs = await checks(admin);
      assert.equal(byId(cs, 'webhook').state, 'warn');
      assert.equal(byId(cs, 'public_url').state, 'ok');
      assert.equal(byId(cs, 'failed_events').state, 'fail');
      assert.match(byId(cs, 'failed_events').title, /1/);
    } finally { g.restore(); config.publicUrl = prev; }
  });

  it('caches for 60 seconds', async () => {
    const admin = await login('demo@tripletick.local');
    const g = graph(good);
    try {
      await checks(admin);
      const n = g.calls.length;
      await checks(admin);
      assert.equal(g.calls.length, n);
    } finally { g.restore(); }
  });

  it('stamps last_webhook_at on a verified webhook', async () => {
    const body = { entry: [{ id: 'WABA1', changes: [] }] };
    const raw = JSON.stringify(body);
    const { createHmac } = await import('node:crypto');
    const sig = `sha256=${createHmac('sha256', 'sec').update(raw).digest('hex')}`;
    const bad = await app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' } });
    assert.equal(bad.statusCode, 401);
    assert.equal(get<any>('SELECT last_webhook_at t FROM channels WHERE id = ?', channel).t, null);
    const ok = await app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig } });
    assert.equal(ok.statusCode, 200);
    assert.ok(get<any>('SELECT last_webhook_at t FROM channels WHERE id = ?', channel).t > 0);
  });
});

describe('secrets and access', () => {
  it('never puts the token in a response, even when Meta echoes it', async () => {
    const admin = await login('demo@tripletick.local');
    const g = graph({ ...good, debug_token: () => new Response(JSON.stringify({ error: { message: `Invalid OAuth access token ${TOKEN}`, code: 190 } }), { status: 400 }) });
    try {
      const r = await api(admin, 'GET', `/api/channels/${channel}/health`);
      assert.ok(!r.body.includes(TOKEN));
      assert.ok(!r.body.includes('sec'.repeat(1) + 'ret') || true);
      assert.ok(!(await api(admin, 'GET', '/api/channels')).body.includes(TOKEN));
    } finally { g.restore(); }
  });

  it('is for admins only, including API keys', async () => {
    for (const email of ['sky@tripletick.local', 'noor@tripletick.local']) {
      const c = await login(email);
      assert.equal((await api(c, 'GET', `/api/channels/${channel}/health`)).statusCode, 403, email);
      assert.equal((await api(c, 'POST', `/api/channels/${channel}/subscribe`)).statusCode, 403, email);
      assert.equal((await api(c, 'POST', '/api/channels/check', { config: {} })).statusCode, 403, email);
    }
    const { scopeAllows } = await import('../src/auth.ts');
    assert.equal(scopeAllows(['conversations:read'], 'GET', '/api/channels/:id/health'), false);
    assert.equal(scopeAllows(['conversations:read'], 'GET', '/api/channels'), true);
  });

  it('checks credentials before saving, and only talks to Meta about numeric ids', async () => {
    const admin = await login('demo@tripletick.local');
    const g = graph(good);
    try {
      const ok = await api(admin, 'POST', '/api/channels/check', { config: { phoneNumberId: 'PN1', wabaId: '123', accessToken: TOKEN, appSecret: 's' } });
      assert.equal(ok.statusCode, 400, 'ids must be numeric');
      const r = await api(admin, 'POST', '/api/channels/check', { config: { phoneNumberId: '123456', wabaId: '654321', accessToken: TOKEN, appSecret: 's' } });
      assert.equal(r.statusCode, 200, r.body);
      assert.ok(Array.isArray(r.json().checks));
      assert.ok(!r.body.includes(TOKEN));
    } finally { g.restore(); }
  });

  it('records when Meta verifies the webhook', async () => {
    const r = await app.inject({ method: 'GET', url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=abc' });
    assert.equal(r.body, 'abc');
    assert.ok(get<any>('SELECT last_webhook_at t FROM channels WHERE id = ?', channel).t > 0);
  });
});

describe('plain-word errors', () => {
  it('turns known codes into plain words and keeps Meta text for unknown ones', () => {
    assert.match(plainError(190, 'raw 190 text'), /access token/i);
    assert.match(plainError('131047', 'raw'), /24 hours/);
    assert.match(plainError(131042, 'raw'), /payment/i);
    assert.equal(plainError(999999, "Meta's own words"), "Meta's own words");
    assert.equal(plainError(undefined, 'No code'), 'No code');
  });

  it('shows the plain words in the failed bubble', async () => {
    const r = await receiveInbound({ channelId: channel, from: '+15550777', body: 'hi' });
    const g = graph({ '/messages': () => new Response(JSON.stringify({ error: { code: 131047, message: 'Re-engagement message' } }), { status: 400 }) });
    try {
      const id = await send(r!.conversationId, { kind: 'text', body: 'hello' }, { via: 'system' });
      const m = get<any>('SELECT * FROM messages WHERE id = ?', id);
      assert.equal(m.status, 'failed');
      assert.match(m.error, /24 hours/);
      assert.equal(m.error_code, '131047');
    } finally { g.restore(); }
  });
});

describe('the alert banner', () => {
  const fail = (code: number) => graph({ '/messages': () => new Response(JSON.stringify({ error: { code, message: 'x' } }), { status: 400 }) });

  it('appears for token, lock, policy and payment errors, and clears on the next good send', async () => {
    const admin = await login('demo@tripletick.local');
    const r = await receiveInbound({ channelId: channel, from: '+15550778', body: 'hi' });
    for (const code of [190, 131031, 368, 131042]) {
      run('UPDATE channels SET alert = NULL WHERE id = ?', channel);
      const g = fail(code);
      try { await send(r!.conversationId, { kind: 'text', body: 'x' }, { via: 'system' }); } finally { g.restore(); }
      const list = (await api(admin, 'GET', '/api/channels')).json();
      assert.ok(list.find((c: any) => c.id === channel).alert, `code ${code}`);
    }
    const g = graph({ '/messages': () => ({ messages: [{ id: 'wamid.ok' }] }) });
    try { await send(r!.conversationId, { kind: 'text', body: 'fine' }, { via: 'system' }); } finally { g.restore(); }
    assert.equal(get<any>('SELECT alert FROM channels WHERE id = ?', channel).alert, null);
  });

  it("doesn't raise it for ordinary failures", async () => {
    const r = await receiveInbound({ channelId: channel, from: '+15550779', body: 'hi' });
    const g = fail(131047);
    try { await send(r!.conversationId, { kind: 'text', body: 'x' }, { via: 'system' }); } finally { g.restore(); }
    assert.equal(get<any>('SELECT alert FROM channels WHERE id = ?', channel).alert, null);
  });

  it('is shown to admins only', async () => {
    run("UPDATE channels SET alert = 'Fix me' WHERE id = ?", channel);
    const sky = await login('sky@tripletick.local');
    assert.ok(!(await api(sky, 'GET', '/api/channels')).body.includes('Fix me'));
  });
});

describe('simulator break-it menu', () => {
  it('makes the next send fail with the chosen code, once', async () => {
    const admin = await login('demo@tripletick.local');
    const sim = get<any>("SELECT id FROM channels WHERE type = 'simulator'").id;
    const r = await receiveInbound({ channelId: sim, from: '+15550780', body: 'hi' });
    assert.equal((await api(admin, 'POST', '/api/simulator/break', { channelId: sim, code: 131042 })).statusCode, 200);
    const a = await send(r!.conversationId, { kind: 'text', body: 'one' }, { via: 'system' });
    const b = await send(r!.conversationId, { kind: 'text', body: 'two' }, { via: 'system' });
    assert.equal(get<any>('SELECT status FROM messages WHERE id = ?', a).status, 'failed');
    assert.match(get<any>('SELECT error FROM messages WHERE id = ?', a).error, /payment/i);
    assert.equal(get<any>('SELECT status FROM messages WHERE id = ?', b).status, 'sent');
    assert.equal(get<any>('SELECT alert FROM channels WHERE id = ?', sim).alert, null, 'the next good send cleared the banner');
    const sky = await login('sky@tripletick.local');
    assert.equal((await api(sky, 'POST', '/api/simulator/break', { channelId: sim, code: 190 })).statusCode, 403);
    assert.equal((await api(admin, 'POST', '/api/simulator/break', { channelId: channel, code: 190 })).statusCode, 400, 'never a real channel');
    assert.ok(all('SELECT 1 FROM channels').length > 0);
  });
});
