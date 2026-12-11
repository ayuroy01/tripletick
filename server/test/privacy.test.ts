// Task 06: hidden fields that stay hidden.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

process.env.TT_SECRET_KEY = 'test-key';
const { createApp } = await import('../src/app.ts');
const { all, get, openDb, run, setSetting } = await import('../src/db.ts');
const { assign, receiveInbound } = await import('../src/messaging.ts');
const { redactFor } = await import('../src/privacy.ts');
const { seedDemo } = await import('../src/seed.ts');

const SECRET = '12 Secret Lane';
let app: Awaited<ReturnType<typeof createApp>>;
let conv: number;

const login = async (email: string) => (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'tripletick' } })).headers['set-cookie'] as string;
const api = (cookie: string, method: any, url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });
const sim = () => get<any>("SELECT id FROM channels WHERE type = 'simulator' LIMIT 1").id;
const user = (email: string) => get<any>('SELECT id FROM users WHERE email = ?', email).id;

beforeEach(async () => {
  openDb(':memory:');
  seedDemo();
  setSetting('sensitive_fields', ['address']);
  app = await createApp();
  const r = (await receiveInbound({ channelId: sim(), from: '+15550777', name: 'Form Filler', body: '', form: { address: SECRET, topic: 'shipping' } }))!;
  conv = r.conversationId;
  assign(conv, user('noor@tripletick.local'));
});

describe('an agent with a sensitive field', () => {
  it("never sees the address in the chat list or the chat", async () => {
    const noor = await login('noor@tripletick.local');
    const list = await api(noor, 'GET', '/api/conversations');
    assert.ok(list.body.includes('Form Filler'), 'the chat is visible');
    assert.ok(!list.body.includes(SECRET), 'chat list');
    const one = await api(noor, 'GET', `/api/conversations/${conv}`);
    assert.ok(!one.body.includes(SECRET), 'chat');
  });

  it("can't find a chat by searching for the address", async () => {
    const res = await api(await login('noor@tripletick.local'), 'GET', '/api/conversations?q=Secret');
    assert.deepEqual(res.json(), []);
    assert.ok(!res.body.includes(SECRET));
  });

  it('gets no address in a summary or magic replies', async () => {
    const noor = await login('noor@tripletick.local');
    const summary = await api(noor, 'POST', `/api/conversations/${conv}/summary`);
    assert.ok(!summary.body.includes(SECRET), 'summary');
    const magic = await api(noor, 'POST', `/api/conversations/${conv}/magic-replies`);
    assert.ok(!magic.body.includes(SECRET), 'magic replies');
  });

  it('redacts messages for the model the same way as for the screen', () => {
    const m = all<any>("SELECT * FROM messages WHERE conversation_id = ? AND direction = 'in'", conv)[0];
    const agent = get<any>('SELECT * FROM users WHERE email = ?', 'noor@tripletick.local');
    const admin = get<any>('SELECT * FROM users WHERE email = ?', 'demo@tripletick.local');
    assert.ok(!JSON.stringify(redactFor(agent, m)).includes(SECRET));
    assert.ok(JSON.stringify(redactFor(admin, m)).includes(SECRET));
  });

  it('keeps the summary out of the database', async () => {
    await api(await login('demo@tripletick.local'), 'POST', `/api/conversations/${conv}/summary`);
    assert.equal(get<any>('SELECT summary FROM conversations WHERE id = ?', conv).summary, null);
  });
});

describe('everyone else', () => {
  it('lets an admin see the address in the chat, but the list only says a form arrived', async () => {
    const admin = await login('demo@tripletick.local');
    assert.ok((await api(admin, 'GET', `/api/conversations/${conv}`)).body.includes(SECRET));
    const row = (await api(admin, 'GET', '/api/conversations')).json().find((c: any) => c.id === conv);
    assert.equal(row.last_preview, '📋 Form submitted');
  });

  it('lets an admin search form answers', async () => {
    const res = await api(await login('demo@tripletick.local'), 'GET', '/api/conversations?q=Secret');
    assert.equal(res.json().length, 1);
  });
});

describe('searching for card digits', () => {
  it('finds nothing for a masked agent and one chat for an admin', async () => {
    const r = (await receiveInbound({ channelId: sim(), from: '+15550778', name: 'Card Person', body: 'my card is 4111 1111 1111 1111' }))!;
    assign(r.conversationId, user('noor@tripletick.local'));
    const noor = await api(await login('noor@tripletick.local'), 'GET', '/api/conversations?q=4111');
    assert.deepEqual(noor.json(), []);
    const admin = await api(await login('demo@tripletick.local'), 'GET', '/api/conversations?q=4111');
    assert.equal(admin.json().length, 1);
  });

  it('still lets a masked agent search by name and by words', async () => {
    assign((await receiveInbound({ channelId: sim(), from: '+15550779', name: 'Pat Words', body: 'where is my parcel' }))!.conversationId, user('noor@tripletick.local'));
    const noor = await login('noor@tripletick.local');
    assert.equal((await api(noor, 'GET', '/api/conversations?q=Pat')).json().length, 1);
    assert.equal((await api(noor, 'GET', '/api/conversations?q=parcel')).json().length, 1);
  });
});

describe('settings', () => {
  it('gives an agent only what the screens need', async () => {
    const res = await api(await login('noor@tripletick.local'), 'GET', '/api/settings');
    assert.deepEqual(Object.keys(res.json()).sort(), ['fun_mode', 'sla_minutes', 'working_hours', 'workspace_name']);
  });

  it('gives an admin and a manager everything', async () => {
    run("UPDATE users SET role = 'manager' WHERE email = 'sky@tripletick.local'");
    for (const who of ['demo@tripletick.local', 'sky@tripletick.local']) {
      const s = (await api(await login(who), 'GET', '/api/settings')).json();
      assert.deepEqual(s.sensitive_fields, ['address'], who);
      assert.ok('broadcast_rate_per_tick' in s, who);
    }
  });
});
