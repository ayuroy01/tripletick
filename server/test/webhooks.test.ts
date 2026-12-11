// Task 01: reliable webhook intake. Meta gets a fast 200 and one bad item never loses another.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';

process.env.TT_SECRET_KEY = 'test-key';
const { createApp } = await import('../src/app.ts');
const { all, get, insert, openDb, run } = await import('../src/db.ts');
const { setInboundHook } = await import('../src/messaging.ts');
const { drainWebhooks, recoverWebhooks } = await import('../src/webhooks.ts');
const { onInbound } = await import('../src/bots.ts');
const { seedDemo } = await import('../src/seed.ts');

const SECRET = 'app-secret';
let app: Awaited<ReturnType<typeof createApp>>;

const addChannel = (phoneNumberId = '123', secret = SECRET, extra: object = {}, enabled = 1) =>
  insert("INSERT INTO channels(type, name, config, enabled, created_at) VALUES('whatsapp_cloud', 'WA', ?, ?, 0)",
    JSON.stringify({ phoneNumberId, appSecret: secret, accessToken: 'tok', wabaId: `waba-${phoneNumberId}`, ...extra }), enabled);

const post = (payload: object, secret = SECRET) => {
  const body = JSON.stringify(payload);
  return app.inject({
    method: 'POST', url: '/webhooks/whatsapp', payload: body,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` },
  });
};
const text = (id: string, from: string, body = 'hi', phone = '123') => ({ from, id, type: 'text', text: { body }, _phone: phone });
const messages = (...ms: any[]) => ({
  entry: [{ id: 'waba-123', changes: [{ field: 'messages', value: { metadata: { phone_number_id: ms[0]?._phone ?? '123' }, messages: ms.map(({ _phone, ...m }) => m) } }] }],
});
const template = (id: string, event: string, wabaId = 'waba-123') => ({
  entry: [{ id: wabaId, changes: [{ field: 'message_template_status_update', value: { event, message_template_id: Number(id), message_template_name: 't' } }] }],
});
const inboundCount = () => get<any>("SELECT COUNT(*) n FROM messages WHERE external_id LIKE 'w%'").n;
const tick = () => new Promise((r) => setTimeout(r, 20));

beforeEach(async () => {
  openDb(':memory:');
  seedDemo();
  app = await createApp();
});

describe('webhook intake', () => {
  it('replies 200 while the inbound hook is still blocked', async () => {
    addChannel();
    let release!: () => void;
    setInboundHook(() => new Promise<void>((r) => { release = r; }));
    const res = await post(messages(text('w1', '15550001')));
    assert.equal(res.statusCode, 200);
    await tick();
    assert.ok(release, 'the hook ran after the reply');
    release();
    await drainWebhooks();
    setInboundHook(onInbound);
  });

  it('stores the second message when processing the first throws', async () => {
    addChannel();
    setInboundHook(async (_c, body) => { if (body === 'boom') throw new Error('bot crashed'); });
    try {
      await post(messages(text('w1', '15550001', 'boom'), text('w2', '15550002', 'fine')));
      await drainWebhooks();
    } finally { setInboundHook(onInbound); }
    assert.ok(get('SELECT 1 FROM messages WHERE external_id = ?', 'w2'));
    const row = get<any>("SELECT * FROM webhook_events WHERE state = 'pending'");
    assert.equal(row.attempts, 1);
    assert.match(row.error, /bot crashed/);
    assert.equal(all('SELECT 1 FROM webhook_events').length, 1);
  });

  it('runs a bot once when the same payload arrives twice', async () => {
    addChannel();
    let runs = 0;
    setInboundHook(async () => { runs++; });
    try {
      await post(messages(text('w1', '15550001')));
      await drainWebhooks();
      await post(messages(text('w1', '15550001')));
      await drainWebhooks();
    } finally { setInboundHook(onInbound); }
    assert.equal(inboundCount(), 1);
    assert.equal(runs, 1);
  });

  it('processes a running row after recoverWebhooks()', async () => {
    const ch = addChannel();
    insert("INSERT INTO webhook_events(channel_id, sender, data, state, next_at, created_at) VALUES(?, '+15550001', ?, 'running', 0, 0)", ch,
      JSON.stringify({ phoneNumberId: '123', from: '+15550001', name: '', externalId: 'w9', kind: 'text', body: 'left over' }));
    await drainWebhooks();
    assert.equal(inboundCount(), 0, 'running rows are not touched until recovered');
    recoverWebhooks();
    await drainWebhooks();
    assert.equal(inboundCount(), 1);
    assert.equal(all('SELECT 1 FROM webhook_events').length, 0);
  });

  it('keeps one sender in order and does not let a blocked sender hold up another', async () => {
    addChannel();
    const order: string[] = [];
    let releaseA!: () => void;
    setInboundHook(async (_c, body) => {
      order.push(body);
      if (body === 'a1') await new Promise<void>((r) => { releaseA = r; });
    });
    try {
      await post(messages(text('w1', '15550001', 'a1'), text('w2', '15550001', 'a2'), text('w3', '15550002', 'b1')));
      const done = drainWebhooks();
      await tick();
      assert.ok(order.includes('b1'), 'B was processed while A is blocked');
      assert.ok(!order.includes('a2'), 'A2 waits for A1');
      releaseA();
      await done;
    } finally { setInboundHook(onInbound); }
    assert.ok(order.indexOf('a1') < order.indexOf('a2'));
    assert.equal(inboundCount(), 3);
  });

  it('skips a disabled channel with a valid signature', async () => {
    addChannel('123', SECRET, {}, 0);
    const res = await post(messages(text('w1', '15550001')));
    assert.equal(res.statusCode, 200);
    await drainWebhooks();
    assert.equal(inboundCount(), 0);
    assert.equal(all('SELECT 1 FROM webhook_events').length, 0);
  });

  it('skips an unknown number inside a verified payload', async () => {
    addChannel();
    const res = await post(messages(text('w1', '15550001', 'hi', '999')));
    assert.equal(res.statusCode, 200);
    await drainWebhooks();
    assert.equal(inboundCount(), 0);
  });
});

describe('template approval notices', () => {
  const status = (id: number) => get<any>('SELECT status FROM templates WHERE id = ?', id).status;
  const tpl = (channel: number) => insert("INSERT INTO templates(name, body, status, channel_id, external_id, created_at) VALUES('t', 'b', 'PENDING', ?, '777', 0)", channel);

  it('updates the status for a signed notice and leaves another account alone', async () => {
    const mine = addChannel('123', SECRET);
    const other = addChannel('456', 'other-secret');
    const a = tpl(mine);
    const b = tpl(other);
    const res = await post(template('777', 'APPROVED'));
    assert.equal(res.statusCode, 200);
    assert.equal(status(a), 'APPROVED');
    assert.equal(status(b), 'PENDING');
  });

  it('rejects a notice with a bad signature', async () => {
    const t = tpl(addChannel());
    const res = await post(template('777', 'APPROVED'), 'wrong');
    assert.equal(res.statusCode, 401);
    assert.equal(status(t), 'PENDING');
  });
});
