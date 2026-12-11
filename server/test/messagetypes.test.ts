// Task 03: voice notes, video, stickers, documents, locations, contacts, reactions and replies.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it, mock } from 'node:test';

process.env.TT_SECRET_KEY = 'test-key';
const { createApp } = await import('../src/app.ts');
const { all, get, insert, openDb, run, setSetting } = await import('../src/db.ts');
const { setInboundHook, assign, receiveInbound } = await import('../src/messaging.ts');
const { onInbound } = await import('../src/bots.ts');
const { toCloudPayload } = await import('../src/channels/whatsapp.ts');
const { detectMedia } = await import('../src/media.ts');
const { drainWebhooks } = await import('../src/webhooks.ts');
const { seedDemo } = await import('../src/seed.ts');

const SECRET = 'app-secret';
let app: Awaited<ReturnType<typeof createApp>>;

const OGG = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(40, 1)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(40, 2)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(60, 3)]);
const PDF = Buffer.from('%PDF-1.4\n' + 'x'.repeat(50));
const ZIP = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(30)]);

const addChannel = () =>
  insert("INSERT INTO channels(type, name, config, enabled, created_at) VALUES('whatsapp_cloud', 'WA', ?, 1, 0)",
    JSON.stringify({ phoneNumberId: '123', appSecret: SECRET, accessToken: 'tok', wabaId: 'waba-123' }));
const post = (messages: object[]) => {
  const body = JSON.stringify({ entry: [{ id: 'waba-123', changes: [{ field: 'messages', value: { metadata: { phone_number_id: '123' }, messages } }] }] });
  return app.inject({
    method: 'POST', url: '/webhooks/whatsapp', payload: body,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}` },
  });
};
const login = async (email: string) => (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'tripletick' } })).headers['set-cookie'] as string;
const api = (cookie: string, method: any, url: string, payload?: object, headers: object = {}) => app.inject({ method, url, payload, headers: { cookie, ...headers } });
const sim = () => get<any>("SELECT id FROM channels WHERE type = 'simulator' LIMIT 1").id;
const stored = (id: string) => {
  const m = get<any>('SELECT * FROM messages WHERE external_id = ?', id);
  return m && { ...m, payload: JSON.parse(m.payload) };
};

/** Meta's two-step media download: a lookup, then the file. */
function fakeMedia(files: Record<string, Buffer>, opts: { fileSize?: number } = {}) {
  return mock.method(globalThis, 'fetch', async (url: any) => {
    const u = String(url);
    const id = u.split('/').pop()!;
    if (u.includes('graph.facebook.com')) {
      if (!files[id]) throw new Error('lookup failed');
      return new Response(JSON.stringify({ url: `https://cdn.example/${id}`, file_size: opts.fileSize ?? files[id].length }));
    }
    return new Response(new Uint8Array(files[id]));
  });
}
async function receive(messages: object[], files: Record<string, Buffer> = {}) {
  addChannel();
  const m = fakeMedia(files);
  try {
    assert.equal((await post(messages)).statusCode, 200);
    await drainWebhooks();
  } finally { m.mock.restore(); }
}

beforeEach(async () => {
  openDb(':memory:');
  seedDemo();
  app = await createApp();
});

describe('incoming message types', () => {
  it('stores a voice note as media with voice = true', async () => {
    await receive([{ from: '15550001', id: 'a1', type: 'audio', audio: { id: 'm1', mime_type: 'audio/ogg; codecs=opus', voice: true } }], { m1: OGG });
    const m = stored('a1');
    assert.equal(m.kind, 'media');
    assert.equal(m.payload.voice, true);
    assert.match(m.payload.mediaFile, /\.ogg$/);
    assert.equal(get<any>('SELECT last_preview p FROM conversations ORDER BY id DESC LIMIT 1').p, '🎤 Voice message');
  });

  it('stores a video and a sticker', async () => {
    await receive([
      { from: '15550001', id: 'v1', type: 'video', video: { id: 'm2', mime_type: 'video/mp4' } },
      { from: '15550002', id: 's1', type: 'sticker', sticker: { id: 'm3', mime_type: 'image/webp' } },
    ], { m2: MP4, m3: WEBP });
    assert.match(stored('v1').payload.mediaFile, /\.mp4$/);
    assert.match(stored('s1').payload.mediaFile, /\.webp$/);
    assert.equal(stored('v1').kind, 'media');
  });

  it('stores a document of any type as an attachment and keeps a mismatch as .bin', async () => {
    await receive([
      { from: '15550001', id: 'd1', type: 'document', document: { id: 'm4', mime_type: 'application/zip', filename: 'sheet.xlsx' } },
      { from: '15550002', id: 'd2', type: 'image', image: { id: 'm5', mime_type: 'image/png' } },
    ], { m4: ZIP, m5: PDF });
    assert.equal(stored('d1').payload.fileName, 'sheet.xlsx');
    assert.match(stored('d1').payload.mediaFile, /\.bin$/);
    assert.match(stored('d2').payload.mediaFile, /\.bin$/, 'declared png but bytes are a pdf');
  });

  it('stores a location', async () => {
    await receive([{ from: '15550001', id: 'l1', type: 'location', location: { latitude: 12.5, longitude: 77.25, name: 'Shop', address: '1 Main St' } }]);
    const m = stored('l1');
    assert.equal(m.kind, 'location');
    assert.deepEqual(m.payload, { lat: 12.5, lng: 77.25, name: 'Shop', address: '1 Main St' });
    assert.equal(m.body, '📍 Shop');
  });

  it('stores shared contacts', async () => {
    await receive([{ from: '15550001', id: 'c1', type: 'contacts', contacts: [{ name: { formatted_name: 'Pat Lee' }, phones: [{ phone: '+1 555 0100' }] }] }]);
    const m = stored('c1');
    assert.equal(m.kind, 'contacts');
    assert.deepEqual(m.payload, [{ name: 'Pat Lee', phones: ['+1 555 0100'] }]);
    assert.equal(m.body, '👤 Pat Lee');
  });

  it('keeps unknown types as unsupported', async () => {
    await receive([{ from: '15550001', id: 'u1', type: 'order', order: {} }]);
    assert.equal(stored('u1').body, '[unsupported order message]');
  });

  it('applies a reaction to the message, then removes it, without a bot or unread', async () => {
    addChannel();
    await post([{ from: '15550001', id: 'r0', type: 'text', text: { body: 'hello' } }]);
    await drainWebhooks();
    const conv = get<any>('SELECT id FROM conversations WHERE id = (SELECT conversation_id FROM messages WHERE external_id = ?)', 'r0').id;
    run('UPDATE conversations SET unread = 0, last_inbound_at = 1 WHERE id = ?', conv);
    let hooks = 0;
    setInboundHook(async () => { hooks++; });
    try {
      await post([{ from: '15550001', id: 'r1', type: 'reaction', reaction: { message_id: 'r0', emoji: '👍' } }]);
      await drainWebhooks();
      assert.equal(stored('r0').payload.reactions.customer, '👍');
      assert.equal(stored('r1'), undefined, 'a reaction is not a message');
      const c = get<any>('SELECT unread, last_inbound_at FROM conversations WHERE id = ?', conv);
      assert.equal(c.unread, 0);
      assert.ok(c.last_inbound_at > 1, 'a reaction still opens the 24-hour window');
      assert.equal(hooks, 0);
      await post([{ from: '15550001', id: 'r2', type: 'reaction', reaction: { message_id: 'r0', emoji: '' } }]);
      await drainWebhooks();
      assert.equal(stored('r0').payload.reactions?.customer, undefined);
    } finally { setInboundHook(onInbound); }
  });

  it('links a reply to the quoted message', async () => {
    addChannel();
    await post([{ from: '15550001', id: 'q0', type: 'text', text: { body: 'the original question' } }]);
    await drainWebhooks();
    await post([{ from: '15550001', id: 'q1', type: 'text', text: { body: 'a reply' }, context: { id: 'q0' } }]);
    await drainWebhooks();
    const r = stored('q1').payload.replyTo;
    assert.equal(r.id, stored('q0').id);
    assert.match(r.preview, /the original question/);
  });

  it('does not fire keyword bots on a voice note', async () => {
    let text: string | undefined;
    setInboundHook(async (_c, t) => { text = t; });
    try {
      await receive([{ from: '15550001', id: 'a2', type: 'audio', audio: { id: 'm1', mime_type: 'audio/ogg', voice: true } }], { m1: OGG });
    } finally { setInboundHook(onInbound); }
    assert.equal(text, '');
  });

  it('ends a failed download as a visible message after the last retry', async () => {
    addChannel();
    const m = fakeMedia({}); // every lookup fails
    try {
      await post([{ from: '15550001', id: 'f1', type: 'audio', audio: { id: 'gone', mime_type: 'audio/ogg' } }]);
      for (let i = 0; i < 5; i++) {
        await drainWebhooks();
        if (i < 4) assert.equal(stored('f1'), undefined, 'not stored while retries remain');
        run('UPDATE webhook_events SET next_at = 0');
      }
    } finally { m.mock.restore(); }
    assert.equal(stored('f1').body, '[media could not be downloaded]');
    assert.equal(all('SELECT 1 FROM webhook_events').length, 0);
  });

  it('refuses a file over the size limit without downloading it', async () => {
    addChannel();
    let downloaded = false;
    const m = mock.method(globalThis, 'fetch', async (url: any) => {
      if (String(url).includes('graph.facebook.com')) return new Response(JSON.stringify({ url: 'https://cdn.example/x', file_size: 200 * 1024 * 1024 }));
      downloaded = true;
      return new Response(new Uint8Array(OGG));
    });
    try {
      await post([{ from: '15550001', id: 'big', type: 'video', video: { id: 'x', mime_type: 'video/mp4' } }]);
      await drainWebhooks();
    } finally { m.mock.restore(); }
    assert.equal(downloaded, false);
  });
});

describe('detecting file types', () => {
  it('recognises the supported formats from their first bytes', () => {
    assert.equal(detectMedia(PNG)?.ext, 'png');
    assert.equal(detectMedia(OGG)?.ext, 'ogg');
    assert.equal(detectMedia(MP4)?.mime, 'video/mp4');
    assert.equal(detectMedia(PDF)?.ext, 'pdf');
    assert.equal(detectMedia(WEBP)?.ext, 'webp');
    assert.equal(detectMedia(Buffer.from('<html><script>alert(1)</script>')), null);
  });
});

describe('files', () => {
  const upload = (cookie: string, name: string, mime: string, buf: Buffer) => api(cookie, 'POST', '/api/media', { name, mime, data: buf.toString('base64') });

  it('refuses HTML disguised as a PNG', async () => {
    const res = await upload(await login('demo@tripletick.local'), 'x.png', 'image/png', Buffer.from('<html><script>alert(1)</script></html>'));
    assert.equal(res.statusCode, 415);
  });

  it('accepts voice and video uploads', async () => {
    const cookie = await login('demo@tripletick.local');
    assert.equal((await upload(cookie, 'v.ogg', 'audio/ogg', OGG)).statusCode, 200);
    assert.equal((await upload(cookie, 'v.mp4', 'video/mp4', MP4)).statusCode, 200);
  });

  it('serves a single Range as 206 and never serves a document inline', async () => {
    const cookie = await login('demo@tripletick.local');
    const up = (await upload(cookie, 'v.ogg', 'audio/ogg', OGG)).json();
    const r = await api(cookie, 'GET', `/api/media/${up.mediaFile}`, undefined, { range: 'bytes=0-3' });
    assert.equal(r.statusCode, 206);
    assert.equal(r.headers['content-range'], `bytes 0-3/${OGG.length}`);
    assert.equal(r.rawPayload.length, 4);
    const full = await api(cookie, 'GET', `/api/media/${up.mediaFile}`);
    assert.equal(full.headers['content-type'], 'audio/ogg');
    assert.equal(full.headers['accept-ranges'], 'bytes');
    const pdf = (await upload(cookie, 'a.pdf', 'application/pdf', PDF)).json();
    const d = await api(cookie, 'GET', `/api/media/${pdf.mediaFile}`);
    assert.match(String(d.headers['content-disposition']), /attachment/);
  });

  it("won't give an agent a file from a chat they can't see", async () => {
    await receive([{ from: '15550001', id: 'p1', type: 'image', image: { id: 'm1', mime_type: 'image/png' } }], { m1: PNG });
    const msg = stored('p1');
    const noor = get<any>("SELECT id FROM users WHERE email = 'noor@tripletick.local'").id;
    assign(msg.conversation_id, noor);
    const file = msg.payload.mediaFile;
    assert.equal((await api(await login('sky@tripletick.local'), 'GET', `/api/media/${file}`)).statusCode, 404);
    assert.equal((await api(await login('noor@tripletick.local'), 'GET', `/api/media/${file}`)).statusCode, 200);
    assert.equal((await api(await login('demo@tripletick.local'), 'GET', `/api/media/${file}`)).statusCode, 200);
  });

  it("lets only admins and the uploader fetch an unattached upload", async () => {
    const sky = await login('sky@tripletick.local');
    const up = (await upload(sky, 'a.png', 'image/png', PNG)).json();
    assert.equal((await api(sky, 'GET', `/api/media/${up.mediaFile}`)).statusCode, 200);
    assert.equal((await api(await login('noor@tripletick.local'), 'GET', `/api/media/${up.mediaFile}`)).statusCode, 404);
    assert.equal((await api(await login('demo@tripletick.local'), 'GET', `/api/media/${up.mediaFile}`)).statusCode, 200);
  });
});

describe('outgoing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tt-media-'));
  it('sends audio without a caption and video with one', async () => {
    const audio = join(dir, 'a.ogg'); writeFileSync(audio, OGG);
    const video = join(dir, 'v.mp4'); writeFileSync(video, MP4);
    const m = mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ id: 'M1' })));
    try {
      const cfg: any = { phoneNumberId: '1', accessToken: 't' };
      const a: any = await toCloudPayload(cfg, { kind: 'media', to: '+1555', body: 'ignored', filePath: audio, mime: 'audio/ogg', fileName: 'a.ogg' });
      assert.deepEqual([a.type, a.audio], ['audio', { id: 'M1' }]);
      const v: any = await toCloudPayload(cfg, { kind: 'media', to: '+1555', body: 'look', filePath: video, mime: 'video/mp4', fileName: 'v.mp4' });
      assert.deepEqual([v.type, v.video], ['video', { id: 'M1', caption: 'look' }]);
    } finally { m.mock.restore(); }
  });

  it('sends a reply with context and refuses a message from another chat', async () => {
    const cookie = await login('demo@tripletick.local');
    const a = (await receiveInbound({ channelId: sim(), from: '+15550801', body: 'one' }))!;
    const b = (await receiveInbound({ channelId: sim(), from: '+15550802', body: 'two' }))!;
    const ok = await api(cookie, 'POST', `/api/conversations/${a.conversationId}/messages`, { body: 'ok', replyTo: a.messageId });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(JSON.parse(get<any>('SELECT payload FROM messages WHERE id = ?', ok.json().id).payload).replyTo.id, a.messageId);
    const bad = await api(cookie, 'POST', `/api/conversations/${a.conversationId}/messages`, { body: 'no', replyTo: b.messageId });
    assert.equal(bad.statusCode, 400);
  });

  it('sends the reply as context.message_id on WhatsApp', async () => {
    const p: any = await toCloudPayload({} as any, { kind: 'text', to: '+1555', body: 'x', replyTo: 'wamid.abc' });
    assert.deepEqual(p.context, { message_id: 'wamid.abc' });
  });

  it('reacts to a message without creating one, and respects the window', async () => {
    const cookie = await login('demo@tripletick.local');
    const r = (await receiveInbound({ channelId: sim(), from: '+15550803', body: 'hi', externalId: 'wamid.in1' }))!;
    const before = get<any>('SELECT COUNT(*) n FROM messages').n;
    const res = await api(cookie, 'POST', `/api/messages/${r.messageId}/reaction`, { emoji: '❤️' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(get<any>('SELECT COUNT(*) n FROM messages').n, before);
    assert.equal(JSON.parse(get<any>('SELECT payload FROM messages WHERE id = ?', r.messageId).payload).reactions.agent, '❤️');
    run('UPDATE conversations SET last_inbound_at = ? WHERE id = ?', Date.now() - 30 * 3600e3, r.conversationId);
    assert.equal((await api(cookie, 'POST', `/api/messages/${r.messageId}/reaction`, { emoji: '👍' })).statusCode, 422);
  });

  it("won't let an agent react in a chat they can't see", async () => {
    const r = (await receiveInbound({ channelId: sim(), from: '+15550804', body: 'hi' }))!;
    assign(r.conversationId, get<any>("SELECT id FROM users WHERE email = 'noor@tripletick.local'").id);
    const res = await api(await login('sky@tripletick.local'), 'POST', `/api/messages/${r.messageId}/reaction`, { emoji: '👍' });
    assert.equal(res.statusCode, 404);
  });

  it('masks shared phone numbers for masked agents', async () => {
    setSetting('mask_for_agents', true);
    await receive([{ from: '15550001', id: 'c9', type: 'contacts', contacts: [{ name: { formatted_name: 'Pat' }, phones: [{ phone: '+15550100123' }] }] }]);
    const msg = stored('c9');
    assign(msg.conversation_id, get<any>("SELECT id FROM users WHERE email = 'noor@tripletick.local'").id);
    const r = await api(await login('noor@tripletick.local'), 'GET', `/api/conversations/${msg.conversation_id}`);
    assert.ok(!r.body.includes('15550100123'));
  });
});
