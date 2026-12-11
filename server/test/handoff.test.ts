// Task 05: bots, the AI and people don't talk over each other.
import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';

// Own file, so the Claude client is built with a key. The mocked fetch below answers it.
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.TT_SECRET_KEY = 'test-key';
const { createApp } = await import('../src/app.ts');
const { all, get, insert, openDb, run, setSetting } = await import('../src/db.ts');
const { HUMAN_HOLD_MS, receiveInbound, send } = await import('../src/messaging.ts');
const { seedDemo } = await import('../src/seed.ts');

let app: Awaited<ReturnType<typeof createApp>>;
let gate: Promise<void> = Promise.resolve();
let metaStatus = 200;

const claudeReply = (text: string) => new Response(
  JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }),
  { status: 200, headers: { 'content-type': 'application/json' } },
);
// One mock for the whole file, because the SDK keeps the fetch it finds when it is first used.
mock.method(globalThis, 'fetch', async (url: any) => {
  if (String(url).includes('anthropic')) { await gate; return claudeReply('Standard shipping takes 3 to 5 business days.'); }
  if (metaStatus !== 200) return new Response(JSON.stringify({ error: { code: 131026, message: 'Message undeliverable' } }), { status: 400 });
  return new Response(JSON.stringify({ messages: [{ id: `wamid.${Math.random()}` }] }));
});

const login = async (email: string) => (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'tripletick' } })).headers['set-cookie'] as string;
const api = (cookie: string, method: any, url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });
const user = (email: string) => get<any>('SELECT id FROM users WHERE email = ?', email).id;
const sim = () => get<any>("SELECT id FROM channels WHERE type = 'simulator' LIMIT 1").id;
const conv = (id: number) => get<any>('SELECT * FROM conversations WHERE id = ?', id);
const sent = (conversationId: number, via: string) => get<any>("SELECT COUNT(*) n FROM messages WHERE conversation_id = ? AND direction = 'out' AND via = ?", conversationId, via).n;
const hello = (from: string, body: string, channelId = sim()) => receiveInbound({ channelId, from, body });
const SHIPPING = 'How long does shipping take?';

beforeEach(async () => {
  gate = Promise.resolve();
  metaStatus = 200;
  openDb(':memory:');
  seedDemo();
  setSetting('ai_agent_enabled', true);
  setSetting('auto_assign', false);
  app = await createApp();
});

describe('a person stepping in', () => {
  it("keeps bots and the AI out after an agent replies in an unassigned chat, and assigns it", async () => {
    const r = (await hello('+15550901', 'hi'))!;
    const sky = user('sky@tripletick.local');
    await send(r.conversationId, { kind: 'text', body: 'Hi, this is Sky' }, { via: 'agent', userId: sky });
    assert.equal(conv(r.conversationId).assignee_id, sky);
    assert.ok(conv(r.conversationId).human_until > Date.now() + HUMAN_HOLD_MS - 5000);
    await hello('+15550901', 'menu');
    await hello('+15550901', SHIPPING);
    assert.equal(sent(r.conversationId, 'bot'), 0);
    assert.equal(sent(r.conversationId, 'ai'), 0);
  });

  it('holds an API-key send but does not assign the chat', async () => {
    const r = (await hello('+15550902', 'hi'))!;
    await send(r.conversationId, { kind: 'text', body: 'From a script' }, { via: 'api', userId: user('demo@tripletick.local') });
    assert.equal(conv(r.conversationId).assignee_id, null);
    assert.ok(conv(r.conversationId).human_until > Date.now());
    await hello('+15550902', 'menu');
    assert.equal(sent(r.conversationId, 'bot'), 0);
  });

  it("doesn't hold the bot for a message with no person behind it, such as a Shopify order", async () => {
    const r = (await hello('+15550903', 'hi'))!;
    await send(r.conversationId, { kind: 'text', body: 'Your order shipped' }, { via: 'api' });
    assert.equal(conv(r.conversationId).human_until, null);
    await hello('+15550903', 'menu');
    assert.ok(sent(r.conversationId, 'bot') > 0);
  });

  it('drops the AI answer when an agent replies while it is thinking', async () => {
    const r = (await hello('+15550904', 'hi'))!;
    let release!: () => void;
    gate = new Promise((ok) => { release = ok; });
    const asking = hello('+15550904', SHIPPING);
    await new Promise((ok) => setTimeout(ok, 30)); // the AI request is now waiting on the gate
    await send(r.conversationId, { kind: 'text', body: "I'll take it from here" }, { via: 'agent', userId: user('sky@tripletick.local') });
    release();
    await asking;
    assert.equal(sent(r.conversationId, 'ai'), 0);
  });

  it('stops a bot that is mid-flow when a person steps in', async () => {
    const bot = insert("INSERT INTO bots(name, enabled, trigger, graph, created_at) VALUES('slow', 1, ?, ?, 0)", JSON.stringify({ type: 'keyword', keywords: ['slowbot'] }), JSON.stringify({
      nodes: [{ id: 's', type: 'start', data: {} }, { id: 'a', type: 'ai', data: {} }, { id: 'm', type: 'message', data: { text: 'bot says more' } }],
      edges: [{ source: 's', target: 'a' }, { source: 'a', target: 'm', sourceHandle: 'answered' }, { source: 'a', target: 'm', sourceHandle: 'unsure' }],
    }));
    run('UPDATE bots SET enabled = 0 WHERE id != ?', bot);
    const r = (await hello('+15550905', 'hi'))!;
    let release!: () => void;
    gate = new Promise((ok) => { release = ok; });
    const asking = hello('+15550905', `slowbot ${SHIPPING}`);
    await new Promise((ok) => setTimeout(ok, 30));
    await send(r.conversationId, { kind: 'text', body: 'Taking over' }, { via: 'agent', userId: user('sky@tripletick.local') });
    release();
    await asking;
    assert.equal(sent(r.conversationId, 'bot'), 0, 'the bot said nothing more');
    assert.equal(sent(r.conversationId, 'ai'), 0);
    assert.equal(get<any>('SELECT status FROM bot_runs WHERE bot_id = ?', bot).status, 'handoff');
  });
});

describe('a bot whose message failed', () => {
  it('ends the run, hands the chat to a person and waits for nothing', async () => {
    const wa = insert("INSERT INTO channels(type, name, config, created_at) VALUES('whatsapp_cloud', 'WA', ?, 0)", JSON.stringify({ phoneNumberId: '1', accessToken: 't', appSecret: 's' }));
    const r = (await receiveInbound({ channelId: wa, from: '+15550906', body: 'hi' }))!;
    metaStatus = 400;
    await receiveInbound({ channelId: wa, from: '+15550906', body: 'menu' });
    const runRow = get<any>('SELECT * FROM bot_runs WHERE conversation_id = ?', r.conversationId);
    assert.equal(runRow.status, 'failed');
    assert.equal(all("SELECT 1 FROM bot_runs WHERE status IN ('waiting', 'sleeping', 'running')").length, 0);
    assert.ok(conv(r.conversationId).assignee_id, 'a person has the chat');
    assert.ok(conv(r.conversationId).first_response_at === null && conv(r.conversationId).sla_due_at > Date.now() - 5000, 'the SLA clock restarted');
  });
});

describe('giving the chat back', () => {
  async function takenOver() {
    const r = (await hello('+15550907', 'hi'))!;
    const sky = user('sky@tripletick.local');
    await send(r.conversationId, { kind: 'text', body: 'Mine' }, { via: 'agent', userId: sky });
    return r.conversationId;
  }

  it('lets the bot answer again after Release', async () => {
    const id = await takenOver();
    const res = await api(await login('sky@tripletick.local'), 'POST', `/api/conversations/${id}/release`);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(conv(id).human_until, null);
    assert.equal(conv(id).assignee_id, null);
    await hello('+15550907', 'menu');
    assert.ok(sent(id, 'bot') > 0);
  });

  it("won't let an agent release another agent's chat", async () => {
    const id = await takenOver(); // assigned to Sky
    run('UPDATE conversations SET assignee_id = ? WHERE id = ?', user('demo@tripletick.local'), id);
    // Visible to nobody else, so it looks like it doesn't exist.
    const res = await api(await login('sky@tripletick.local'), 'POST', `/api/conversations/${id}/release`);
    assert.ok([403, 404].includes(res.statusCode));
    assert.ok(conv(id).human_until > Date.now());
  });

  it('lets the bot answer again after the chat is resolved', async () => {
    const r = (await hello('+15550908', 'hi'))!;
    await send(r.conversationId, { kind: 'text', body: 'From a script' }, { via: 'api', userId: user('demo@tripletick.local') });
    await api(await login('demo@tripletick.local'), 'PATCH', `/api/conversations/${r.conversationId}`, { status: 'resolved' });
    assert.equal(conv(r.conversationId).human_until, null);
    await hello('+15550908', 'menu');
    assert.ok(sent(r.conversationId, 'bot') > 0);
  });
});
