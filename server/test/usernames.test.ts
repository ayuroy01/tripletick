// Task 02: customers whose phone number Meta hides (business-scoped user ids, "BSUIDs").
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, describe, it, mock } from 'node:test';

process.env.TT_SECRET_KEY = 'test-key';
const { createApp } = await import('../src/app.ts');
const { all, get, insert, openDb, run, setSetting } = await import('../src/db.ts');
const { hasPhone, mergeContacts, resolveContact, send, SendBlocked, assign } = await import('../src/messaging.ts');
const { parseWebhook, toCloudPayload } = await import('../src/channels/whatsapp.ts');
const { drainWebhooks } = await import('../src/webhooks.ts');
const { seedDemo } = await import('../src/seed.ts');

const SECRET = 'app-secret';
let app: Awaited<ReturnType<typeof createApp>>;

const addChannel = () =>
  insert("INSERT INTO channels(type, name, config, enabled, created_at) VALUES('whatsapp_cloud', 'WA', ?, 1, 0)",
    JSON.stringify({ phoneNumberId: '123', appSecret: SECRET, accessToken: 'tok', wabaId: 'waba-123' }));
const post = (payload: object) => {
  const body = JSON.stringify(payload);
  return app.inject({
    method: 'POST', url: '/webhooks/whatsapp', payload: body,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}` },
  });
};
const change = (value: object) => ({ entry: [{ id: 'waba-123', changes: [{ field: 'messages', value: { metadata: { phone_number_id: '123' }, ...value } }] }] });
const login = async (email: string) => (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'tripletick' } })).headers['set-cookie'] as string;
const sim = () => get<any>("SELECT id FROM channels WHERE type = 'simulator' LIMIT 1").id;
const contactByPhone = (p: string) => get<any>('SELECT * FROM contacts WHERE phone = ?', p);
const convOf = (contactId: number) => get<any>('SELECT * FROM conversations WHERE contact_id = ?', contactId);

beforeEach(async () => {
  openDb(':memory:');
  seedDemo();
  app = await createApp();
});

describe('username-only customers', () => {
  const usernameOnly = (id: string, bsuid = 'US.111') => change({
    contacts: [{ user_id: bsuid, profile: { name: 'Sam', username: 'sam_k' } }],
    messages: [{ from_user_id: bsuid, id, type: 'text', text: { body: 'hi' } }],
  });

  it('stores their message and answers with recipient, not to', async () => {
    addChannel();
    const res = await post(usernameOnly('w1'));
    assert.equal(res.statusCode, 200);
    await drainWebhooks();
    const k = contactByPhone('@US.111');
    assert.ok(k, 'contact created with the @BSUID placeholder');
    assert.equal(k.username, 'sam_k');
    assert.equal(k.name, 'Sam');
    const sent: any[] = [];
    const m = mock.method(globalThis, 'fetch', async (_url: any, init: any) => { sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ messages: [{ id: 'wamid.out' }] })); });
    try {
      await send(convOf(k.id).id, { kind: 'text', body: 'hello' });
    } finally { m.mock.restore(); }
    assert.equal(sent[0].recipient, 'US.111');
    assert.ok(!('to' in sent[0]));
  });

  it('puts @ contacts into recipient in the cloud payload', async () => {
    const p: any = await toCloudPayload({} as any, { kind: 'text', to: '@US.5', body: 'x' });
    assert.equal(p.recipient, 'US.5');
    assert.ok(!('to' in p));
    const q: any = await toCloudPayload({} as any, { kind: 'text', to: '+1 555-0001', body: 'x' });
    assert.equal(q.to, '15550001');
    assert.ok(!('recipient' in q));
  });

  it('never creates a +undefined or + contact', async () => {
    addChannel();
    await post(change({ messages: [{ id: 'w1', type: 'text', text: { body: 'no id at all' } }] }));
    await drainWebhooks();
    assert.equal(all("SELECT 1 FROM contacts WHERE phone IN ('+', '+undefined')").length, 0);
  });

  it('keeps all messages in one contact when the number shows up later', async () => {
    addChannel();
    await post(usernameOnly('w1'));
    await drainWebhooks();
    await post(change({
      contacts: [{ wa_id: '15550123', user_id: 'US.111', profile: { name: 'Sam', username: 'sam_k' } }],
      messages: [{ from: '15550123', from_user_id: 'US.111', id: 'w2', type: 'text', text: { body: 'again' } }],
    }));
    await drainWebhooks();
    assert.equal(all("SELECT 1 FROM contacts WHERE phone = '@US.111'").length, 0);
    const k = contactByPhone('+15550123');
    assert.ok(k);
    const convs = all('SELECT id FROM conversations WHERE contact_id = ?', k.id);
    assert.equal(convs.length, 1);
    const ids = all<any>("SELECT external_id FROM messages WHERE conversation_id = ? AND direction = 'in' ORDER BY id", convs[0].id).map((m) => m.external_id);
    assert.deepEqual(ids, ['w1', 'w2']);
  });

  it('merges a phone contact and a BSUID contact into the phone one', () => {
    const ch = sim();
    const a = resolveContact({ phone: '+15550200', name: 'Phone side' });
    const b = resolveContact({ bsuid: 'US.200', username: 'two' });
    assert.notEqual(a, b);
    const ca = insert("INSERT INTO conversations(contact_id, channel_id, unread, last_inbound_at, created_at) VALUES(?, ?, 1, 100, 0)", a, ch);
    const cb = insert("INSERT INTO conversations(contact_id, channel_id, unread, last_inbound_at, created_at) VALUES(?, ?, 2, 200, 0)", b, ch);
    insert("INSERT INTO messages(conversation_id, direction, kind, body, status, created_at) VALUES(?, 'in', 'text', 'first', 'read', 1)", ca);
    insert("INSERT INTO messages(conversation_id, direction, kind, body, status, created_at) VALUES(?, 'in', 'text', 'second', 'read', 2)", cb);
    const merged = resolveContact({ phone: '+15550200', bsuid: 'US.200' });
    assert.equal(merged, a);
    assert.equal(get('SELECT 1 FROM contacts WHERE id = ?', b), undefined);
    const conv = convOf(a);
    assert.equal(conv.id, ca);
    assert.equal(conv.unread, 3);
    assert.equal(conv.last_inbound_at, 200);
    assert.deepEqual(all<any>('SELECT body FROM messages WHERE conversation_id = ? ORDER BY id', ca).map((m) => m.body), ['first', 'second']);
    assert.equal(get<any>('SELECT contact_id FROM contact_identities WHERE bsuid = ?', 'US.200').contact_id, a);
  });

  it('fills in the number of a BSUID contact when it is learned', () => {
    const id = resolveContact({ bsuid: 'US.300', username: 'three' });
    assert.equal(resolveContact({ phone: '+15550300', bsuid: 'US.300' }), id);
    assert.equal(get<any>('SELECT phone FROM contacts WHERE id = ?', id).phone, '+15550300');
  });

  for (const [label, keepOut, dropOut] of [['the kept contact', 1, 0], ['the dropped contact', 0, 1]] as const) {
    it(`stays opted out when ${label} had opted out`, () => {
      const keep = resolveContact({ phone: '+15550400' });
      const drop = resolveContact({ bsuid: 'US.400' });
      run('UPDATE contacts SET opted_in = 1 WHERE id IN (?, ?)', keep, drop);
      if (keepOut) run('UPDATE contacts SET opted_out_at = 50, opted_in = 0 WHERE id = ?', keep);
      if (dropOut) run('UPDATE contacts SET opted_out_at = 90, opted_in = 0 WHERE id = ?', drop);
      mergeContacts(keep, drop);
      const k = get<any>('SELECT * FROM contacts WHERE id = ?', keep);
      assert.equal(k.opted_in, 0);
      assert.equal(k.opted_out_at, keepOut ? 50 : 90);
    });
  }

  it('follows a BSUID change to the same contact', async () => {
    addChannel();
    await post(usernameOnly('w1'));
    await drainWebhooks();
    const before = contactByPhone('@US.111').id;
    await post(change({
      contacts: [{ user_id: 'US.NEW', profile: { name: 'Sam', username: 'sam_k' } }],
      messages: [{ from_user_id: 'US.NEW', id: 'w3', type: 'system', system: { type: 'user_changed_user_id', user_id: 'US.NEW', previous_user_id: 'US.111', body: 'User changed from US.111 to US.NEW' } }],
    }));
    await drainWebhooks();
    assert.equal(get<any>('SELECT contact_id FROM contact_identities WHERE bsuid = ?', 'US.NEW').contact_id, before);
    await post(usernameOnly('w4', 'US.NEW'));
    await drainWebhooks();
    assert.equal(all("SELECT 1 FROM contacts WHERE phone LIKE '@%'").length, 1);
  });

  it('refuses an authentication template to a contact without a number', async () => {
    const id = resolveContact({ bsuid: 'US.500' });
    const conv = insert('INSERT INTO conversations(contact_id, channel_id, last_inbound_at, created_at) VALUES(?, ?, ?, 0)', id, sim(), Date.now());
    const t = insert("INSERT INTO templates(name, body, category, status, created_at) VALUES('otp', 'code', 'AUTHENTICATION', 'APPROVED', 0)");
    await assert.rejects(send(conv, { kind: 'template', templateId: t }), (e: any) => e instanceof SendBlocked && e.code === 'phone_required');
  });
});

describe('parsing', () => {
  it('reads a phone-only payload exactly as before', () => {
    const r = parseWebhook(change({ contacts: [{ wa_id: '15550001', profile: { name: 'Al' } }], messages: [{ from: '15550001', id: 'a', type: 'text', text: { body: 'hi' } }] }));
    assert.equal(r.messages[0].from, '+15550001');
    assert.equal(r.messages[0].name, 'Al');
    assert.equal(r.messages[0].bsuid, undefined);
  });

  it('reads BSUID and username, with from empty', () => {
    const r = parseWebhook(change({ contacts: [{ user_id: 'US.1', profile: { name: 'Al', username: 'al' } }], messages: [{ from_user_id: 'US.1', id: 'a', type: 'text', text: { body: 'hi' } }] }));
    assert.deepEqual([r.messages[0].from, r.messages[0].bsuid, r.messages[0].username, r.messages[0].name], ['', 'US.1', 'al', 'Al']);
  });
});

describe('calls from username-only customers', () => {
  it('creates the right contact for an incoming call', async () => {
    addChannel();
    await post(change({
      contacts: [{ user_id: 'US.222', profile: { name: 'Caller', username: 'caller' } }],
      calls: [{ id: 'wacid.9', from_user_id: 'US.222', to: '1', event: 'connect', direction: 'USER_INITIATED', session: { sdp: 'v=0' } }],
    }));
    const k = contactByPhone('@US.222');
    assert.ok(k);
    assert.equal(get<any>('SELECT COUNT(*) n FROM calls WHERE external_id = ?', 'wacid.9').n, 1);
    assert.equal(all("SELECT 1 FROM contacts WHERE phone IN ('+', '+undefined')").length, 0);
  });
});

describe('privacy', () => {
  it('never shows the BSUID to an agent when masking is on', async () => {
    setSetting('mask_for_agents', true);
    const res = await app.inject({
      method: 'POST', url: '/api/simulator/inbound', headers: { cookie: await login('demo@tripletick.local') },
      payload: { channelId: sim(), bsuid: 'US.SECRET999', username: 'hidden_sam', name: 'Hidden', body: 'hello' },
    });
    assert.equal(res.statusCode, 200, res.body);
    const conv = res.json().conversationId;
    const noor = get<any>("SELECT id FROM users WHERE email = 'noor@tripletick.local'").id;
    assign(conv, noor);
    const cookie = await login('noor@tripletick.local');
    for (const url of ['/api/conversations', `/api/conversations/${conv}`, '/api/contacts']) {
      const r = await app.inject({ method: 'GET', url, headers: { cookie } });
      assert.ok(!r.body.includes('US.SECRET999'), `${url} leaked the BSUID`);
    }
  });

  it('shows @username for a numberless contact', () => {
    assert.ok(!hasPhone('@US.1'));
    assert.ok(hasPhone('+15550001'));
  });
});
