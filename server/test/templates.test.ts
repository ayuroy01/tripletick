// Task 08: full template support.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, it, mock } from 'node:test';

process.env.TT_SECRET_KEY = 'test-key';
const { createApp } = await import('../src/app.ts');
const { config } = await import('../src/config.ts');
const { all, get, insert, openDb, run } = await import('../src/db.ts');
const { buildTemplateComponents, placeholdersOf } = await import('../src/templates.ts');
const { launch } = await import('../src/broadcasts.ts');
const { receiveInbound, send, SendBlocked } = await import('../src/messaging.ts');
const { seedDemo } = await import('../src/seed.ts');

let app: Awaited<ReturnType<typeof createApp>>;
let channel: number;
let conversation: number;
let contactId: number;

const login = async (email: string) => (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'tripletick' } })).headers['set-cookie'] as string;
const api = async (cookie: string, method: any, url: string, payload?: object) => await app.inject({ method, url, payload, headers: { cookie } });

interface Call { url: string; method: string; body: any; headers: Record<string, string> }
/** Replaces fetch and records each call. The handler picks the reply. */
function meta(handler: (c: Call, n: number) => Response | object) {
  const calls: Call[] = [];
  const m = mock.method(globalThis, 'fetch', async (url: any, init: any = {}) => {
    let body = init.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* not JSON */ } }
    const c = { url: String(url), method: init.method ?? 'GET', body, headers: init.headers ?? {} };
    calls.push(c);
    const r = handler(c, calls.length);
    return r instanceof Response ? r : new Response(JSON.stringify(r));
  });
  return { calls, restore: () => m.mock.restore() };
}
const sent = (calls: Call[]) => calls.filter((c) => c.url.endsWith('/messages'));

function template(over: Record<string, unknown> = {}) {
  const t = { name: 't_x', language: 'en', category: 'UTILITY', header: '', body: 'Hi', footer: '', buttons: '[]', variables: '[]', components: '[]', mapping: '{}', status: 'APPROVED', channel_id: channel, ...over };
  return insert(
    'INSERT INTO templates(name, language, category, header, body, footer, buttons, variables, components, mapping, header_media, status, channel_id, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)',
    t.name, t.language, t.category, t.header, t.body, t.footer, t.buttons, t.variables, typeof t.components === 'string' ? t.components : JSON.stringify(t.components),
    typeof t.mapping === 'string' ? t.mapping : JSON.stringify(t.mapping), (t as any).header_media ?? null, t.status, t.channel_id,
  );
}
const comps = (...c: any[]) => c;
const contact = (over: Partial<{ name: string; phone: string; email: string; fields: object }> = {}) => ({ name: 'Maya Cohen', phone: '+15550100', email: 'maya@example.com', ...over, fields: JSON.stringify(over.fields ?? { city: 'Haifa' }) });

beforeEach(async () => {
  openDb(':memory:');
  seedDemo();
  app = await createApp();
  channel = insert("INSERT INTO channels(type, name, config, enabled, created_at) VALUES('whatsapp_cloud', 'WA', ?, 1, 0)", JSON.stringify({ phoneNumberId: '1', wabaId: 'W1', accessToken: 'tok', appSecret: 's', appId: 'APP1' }));
  const m = meta(() => ({ messages: [{ id: 'wamid.in' }] }));
  const r = await receiveInbound({ channelId: channel, from: '+15550100', name: 'Maya Cohen', body: 'hello' });
  m.restore();
  conversation = r!.conversationId;
  contactId = get<any>('SELECT contact_id c FROM conversations WHERE id = ?', conversation).c;
  run("UPDATE contacts SET opted_in = 1, email = 'maya@example.com', fields = '{\"city\":\"Haifa\"}' WHERE id = ?", contactId);
});

describe('placeholders', () => {
  it('lists numbered and named placeholders by place', () => {
    const c = comps({ type: 'HEADER', format: 'TEXT', text: 'Hi {{1}}' }, { type: 'BODY', text: 'Order {{order_id}} for {{name}}' }, { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }, { type: 'URL', text: 'Track', url: 'https://x.test/t/{{1}}' }] });
    assert.deepEqual(placeholdersOf(c).map((p) => p.place), ['header.1', 'body.order_id', 'body.name', 'button.1']);
  });
});

describe('component payloads', () => {
  const build = (t: any, c = contact(), headerMediaId?: string) => buildTemplateComponents({ header: '', body: '', footer: '', buttons: '[]', header_media: null, ...t, components: JSON.stringify(t.components ?? []), mapping: JSON.stringify(t.mapping ?? {}), variables: JSON.stringify(t.variables ?? []) }, c, { headerMediaId });

  it('builds a text header, body, URL button and quick reply like Meta documents', () => {
    const r = build({
      components: comps(
        { type: 'HEADER', format: 'TEXT', text: 'Hello {{1}}' },
        { type: 'BODY', text: 'Order {{1}} is ready in {{2}}' },
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Thanks' }, { type: 'URL', text: 'Track', url: 'https://shop.test/o/{{1}}' }, { type: 'PHONE_NUMBER', text: 'Call', phone_number: '+15550000' }] },
      ),
      mapping: { 'header.1': { field: 'first_name' }, 'body.1': { value: 'A-17' }, 'body.2': { field: 'city' }, 'button.1': { value: 'A-17' } },
    });
    assert.deepEqual(r.missing, []);
    assert.deepEqual(r.components, [
      { type: 'header', parameters: [{ type: 'text', text: 'Maya' }] },
      { type: 'body', parameters: [{ type: 'text', text: 'A-17' }, { type: 'text', text: 'Haifa' }] },
      { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'Thanks' }] },
      { type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: 'A-17' }] },
    ]);
  });

  it('builds image, video and document headers by media id', () => {
    for (const [format, type, extra] of [['IMAGE', 'image', {}], ['VIDEO', 'video', {}], ['DOCUMENT', 'document', { filename: 'menu.pdf' }]] as const) {
      const r = build({ components: comps({ type: 'HEADER', format }, { type: 'BODY', text: 'Look' }), header_media: 'menu.pdf' }, contact(), 'MID1');
      assert.deepEqual(r.components, [{ type: 'header', parameters: [{ type, [type]: { id: 'MID1', ...extra } }] }], format);
    }
  });

  it('builds named placeholders with parameter_name', () => {
    const r = build({ components: comps({ type: 'BODY', text: 'Hi {{customer}}, order {{order_id}}' }), mapping: { 'body.customer': { field: 'first_name' }, 'body.order_id': { value: '77' } } });
    assert.deepEqual(r.components, [{ type: 'body', parameters: [{ type: 'text', parameter_name: 'customer', text: 'Maya' }, { type: 'text', parameter_name: 'order_id', text: '77' }] }]);
  });

  it('builds a copy code button', () => {
    const r = build({ components: comps({ type: 'BODY', text: 'Your coupon' }, { type: 'BUTTONS', buttons: [{ type: 'COPY_CODE', example: 'SAVE20' }] }), mapping: { 'button.0': { value: 'SAVE20' } } });
    assert.deepEqual(r.components, [{ type: 'button', sub_type: 'copy_code', index: '0', parameters: [{ type: 'coupon_code', coupon_code: 'SAVE20' }] }]);
  });

  it('uses the fallback when a field is empty, and reports a missing value when there is none', () => {
    const t = { components: comps({ type: 'BODY', text: 'Hi {{1}} from {{2}}' }), mapping: { 'body.1': { field: 'nickname', fallback: 'friend' }, 'body.2': { field: 'country' } } };
    const r = build(t);
    assert.deepEqual(r.components[0].parameters[0], { type: 'text', text: 'friend' });
    assert.deepEqual(r.missing.map((m: any) => m.place), ['body.2']);
  });

  it('renders the message text', () => {
    const r = build({ components: comps({ type: 'BODY', text: 'Hi {{1}} from {{2}}' }), mapping: { 'body.1': { field: 'first_name' }, 'body.2': { field: 'city' } } });
    assert.equal(r.text, 'Hi Maya from Haifa');
  });

  it('keeps old templates that only have variables working as before', () => {
    const r = build({ body: 'Hi {{1}}, {{2}}', variables: ['first_name', 'city'] });
    assert.deepEqual(r.components, [{ type: 'body', parameters: [{ type: 'text', text: 'Maya' }, { type: 'text', text: 'Haifa' }] }]);
    assert.equal(r.text, 'Hi Maya, Haifa');
    assert.deepEqual(build({ body: 'Hello' }).components, []);
  });
});

describe('sending', () => {
  it('sends the components to Meta', async () => {
    const id = template({ components: comps({ type: 'BODY', text: 'Hi {{1}}' }), mapping: { 'body.1': { field: 'first_name' } } });
    const m = meta(() => ({ messages: [{ id: 'wamid.t1' }] }));
    try {
      await send(conversation, { kind: 'template', templateId: id }, { via: 'system' });
      const body = sent(m.calls)[0].body;
      assert.deepEqual(body.template, { name: 't_x', language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Maya' }] }] });
    } finally { m.restore(); }
  });

  it('blocks the send when a value is missing, and names the placeholder', async () => {
    const id = template({ components: comps({ type: 'BODY', text: 'Hi {{order_id}}' }), mapping: { 'body.order_id': { field: 'order_number' } } });
    const m = meta(() => ({ messages: [{ id: 'x' }] }));
    try {
      await assert.rejects(send(conversation, { kind: 'template', templateId: id }, { via: 'system' }), (e: any) => e instanceof SendBlocked && e.code === 'template_value_missing' && /order_id/.test(e.message));
      assert.equal(sent(m.calls).length, 0);
      assert.equal(get<any>("SELECT COUNT(*) n FROM messages WHERE direction = 'out' AND via = 'system'").n, 0);
    } finally { m.restore(); }
  });

  it('uses a fallback instead of blocking', async () => {
    const id = template({ components: comps({ type: 'BODY', text: 'Hi {{1}}' }), mapping: { 'body.1': { field: 'nickname', fallback: 'there' } } });
    const m = meta(() => ({ messages: [{ id: 'wamid.t2' }] }));
    try {
      const mid = await send(conversation, { kind: 'template', templateId: id }, { via: 'system' });
      assert.equal(get<any>('SELECT body FROM messages WHERE id = ?', mid).body, 'Hi there');
    } finally { m.restore(); }
  });

  it('sends an old variables-only template exactly as before', async () => {
    const id = template({ body: 'Hi {{1}}', variables: '["first_name"]' });
    const m = meta(() => ({ messages: [{ id: 'wamid.t3' }] }));
    try {
      await send(conversation, { kind: 'template', templateId: id }, { via: 'system' });
      assert.deepEqual(sent(m.calls)[0].body.template.components, [{ type: 'body', parameters: [{ type: 'text', text: 'Maya' }] }]);
    } finally { m.restore(); }
  });

  it('blocks a template with a media header and no media chosen', async () => {
    const id = template({ components: comps({ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Look' }) });
    await assert.rejects(send(conversation, { kind: 'template', templateId: id }, { via: 'system' }), (e: any) => e.code === 'template_value_missing' && /image/i.test(e.message));
  });

  it('uploads header media once and reuses the id for 20 days', async () => {
    mkdirSync(config.mediaDir, { recursive: true });
    writeFileSync(join(config.mediaDir, 'promo.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    run("INSERT INTO media(file, mime, name, size, created_at) VALUES('promo.png', 'image/png', 'promo.png', 8, 0)");
    const id = template({ components: comps({ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Look' }), header_media: 'promo.png' });
    const m = meta((c) => (c.url.endsWith('/media') ? { id: 'MEDIA-1' } : { messages: [{ id: `wamid.${Math.random()}` }] }));
    try {
      await send(conversation, { kind: 'template', templateId: id }, { via: 'system' });
      await send(conversation, { kind: 'template', templateId: id }, { via: 'system' });
      assert.equal(m.calls.filter((c) => c.url.endsWith('/media')).length, 1, 'uploaded once');
      assert.deepEqual(sent(m.calls)[1].body.template.components, [{ type: 'header', parameters: [{ type: 'image', image: { id: 'MEDIA-1' } }] }]);
      const row = get<any>('SELECT * FROM media_cache WHERE file = ? AND channel_id = ?', 'promo.png', channel);
      assert.equal(row.external_id, 'MEDIA-1');
      assert.ok(Math.abs(row.expires_at - (Date.now() + 20 * 86400e3)) < 60e3);
      // After it expires the file goes up again.
      run("UPDATE media_cache SET expires_at = 1 WHERE file = 'promo.png'");
      await send(conversation, { kind: 'template', templateId: id }, { via: 'system' });
      assert.equal(m.calls.filter((c) => c.url.endsWith('/media')).length, 2);
    } finally { m.restore(); }
  });

  it("won't send a paused or disabled template, and won't broadcast one", async () => {
    for (const status of ['PAUSED', 'DISABLED', 'DELETED', 'REJECTED']) {
      const id = template({ status });
      await assert.rejects(send(conversation, { kind: 'template', templateId: id }, { via: 'system' }), (e: any) => e.code === 'template_not_approved', status);
      const b = insert("INSERT INTO broadcasts(name, template_id, channel_id, status, created_at) VALUES('b', ?, ?, 'draft', 0)", id, channel);
      assert.throws(() => launch(b), /approved/i, status);
    }
  });
});

describe('sync', () => {
  const remote = (over: Record<string, unknown> = {}) => ({
    id: 'EXT1', name: 'parcel_update', language: 'en', status: 'APPROVED', category: 'UTILITY', quality_score: { score: 'GREEN' },
    components: [{ type: 'BODY', text: 'Order {{1}} shipped' }, { type: 'FOOTER', text: 'Thanks' }, { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Track', url: 'https://x.test/{{1}}' }] }], ...over,
  });
  const sync = async (reply: (c: Call, n: number) => any) => {
    const m = meta(reply);
    try { return await api(await login('demo@tripletick.local'), 'POST', `/api/channels/${channel}/sync-templates`); } finally { m.restore(); }
  };

  it('follows paging links on graph.facebook.com and keeps going past 200 templates', async () => {
    const seen: string[] = [];
    const r = await sync((c, n) => {
      seen.push(c.url);
      if (n === 1) return { data: [remote()], paging: { next: 'https://graph.facebook.com/v26.0/W1/message_templates?after=AAA' } };
      return { data: [remote({ id: 'EXT2', name: 'second' })] };
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().synced, 2);
    assert.equal(seen.length, 2);
    assert.ok(seen[1].includes('after=AAA'));
    assert.equal(get<any>('SELECT COUNT(*) n FROM templates WHERE channel_id = ?', channel).n, 2);
  });

  it('refuses a paging link to another host and never sends the token there', async () => {
    const urls: string[] = [];
    const r = await sync((c, n) => { urls.push(c.url); return n === 1 ? { data: [remote()], paging: { next: 'https://evil.example/steal?after=1' } } : { data: [] }; });
    assert.equal(r.statusCode, 502);
    assert.equal(urls.length, 1);
    assert.equal(get<any>('SELECT COUNT(*) n FROM templates WHERE channel_id = ?', channel).n, 0, 'nothing is half applied');
  });

  it('updates category, components and quality but keeps the mapping', async () => {
    await sync(() => ({ data: [remote()] }));
    const t = get<any>("SELECT * FROM templates WHERE name = 'parcel_update'");
    assert.equal(t.quality, 'GREEN');
    assert.equal(JSON.parse(t.components).length, 3);
    run("UPDATE templates SET mapping = ? WHERE id = ?", JSON.stringify({ 'body.1': { field: 'city' } }), t.id);
    await sync(() => ({ data: [remote({ category: 'MARKETING', quality_score: { score: 'YELLOW' }, components: [{ type: 'BODY', text: 'Order {{1}} shipped today' }] })] }));
    const u = get<any>('SELECT * FROM templates WHERE id = ?', t.id);
    assert.equal(u.category, 'MARKETING');
    assert.equal(u.quality, 'YELLOW');
    assert.equal(u.body, 'Order {{1}} shipped today');
    assert.equal(JSON.parse(u.components).length, 1);
    assert.deepEqual(JSON.parse(u.mapping), { 'body.1': { field: 'city' } });
  });

  it('marks templates that are gone from Meta as DELETED, and leaves local drafts alone', async () => {
    await sync(() => ({ data: [remote(), remote({ id: 'EXT9', name: 'old_one' })] }));
    const draft = template({ name: 'my_draft', status: 'DRAFT' });
    await sync(() => ({ data: [remote()] }));
    assert.equal(get<any>("SELECT status FROM templates WHERE name = 'old_one'").status, 'DELETED');
    assert.equal(get<any>("SELECT status FROM templates WHERE name = 'parcel_update'").status, 'APPROVED');
    assert.equal(get<any>('SELECT status FROM templates WHERE id = ?', draft).status, 'DRAFT');
  });

  it('does not set every placeholder to the name any more', async () => {
    await sync(() => ({ data: [remote()] }));
    const t = get<any>("SELECT * FROM templates WHERE name = 'parcel_update'");
    assert.deepEqual(JSON.parse(t.mapping), {});
    // Unmapped, so sending is blocked and says which placeholder needs a value.
    await assert.rejects(send(conversation, { kind: 'template', templateId: t.id }, { via: 'system' }), (e: any) => e.code === 'template_value_missing' && /\{\{1\}\}/.test(e.message));
  });
});

describe('submit', () => {
  const submit = async (id: number) => api(await login('demo@tripletick.local'), 'POST', `/api/templates/${id}/submit`);

  it('sends real sample values, buttons and named parameters', async () => {
    const id = template({
      status: 'DRAFT', name: 'shipping', category: 'UTILITY',
      components: comps({ type: 'HEADER', format: 'TEXT', text: 'Order {{1}}' }, { type: 'BODY', text: 'Hi {{customer}}, from {{city}}' }, { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Thanks' }, { type: 'URL', text: 'Track', url: 'https://x.test/{{1}}' }, { type: 'PHONE_NUMBER', text: 'Call', phone_number: '+15550000' }] }),
      mapping: { 'header.1': { value: 'A-17', sample: 'A-17' }, 'body.customer': { field: 'first_name', sample: 'Maya' }, 'body.city': { field: 'city', sample: 'Haifa' }, 'button.1': { value: 'A-17', sample: 'A-17' } },
    });
    const m = meta(() => ({ id: 'EXT-NEW', status: 'PENDING' }));
    try {
      const r = await submit(id);
      assert.equal(r.statusCode, 200, r.body);
      const body = m.calls.find((c) => c.url.endsWith('/message_templates'))!.body;
      assert.equal(body.parameter_format, 'NAMED');
      assert.deepEqual(body.components[0], { type: 'HEADER', format: 'TEXT', text: 'Order {{1}}', example: { header_text: ['A-17'] } });
      assert.deepEqual(body.components[1].example, { body_text_named_params: [{ param_name: 'customer', example: 'Maya' }, { param_name: 'city', example: 'Haifa' }] });
      assert.deepEqual(body.components[2].buttons[1], { type: 'URL', text: 'Track', url: 'https://x.test/{{1}}', example: ['https://x.test/A-17'] });
      assert.deepEqual(body.components[2].buttons[2], { type: 'PHONE_NUMBER', text: 'Call', phone_number: '+15550000' });
      assert.equal(get<any>('SELECT status FROM templates WHERE id = ?', id).status, 'PENDING');
    } finally { m.restore(); }
  });

  it('uploads a sample for a media header with the resumable upload API', async () => {
    mkdirSync(config.mediaDir, { recursive: true });
    writeFileSync(join(config.mediaDir, 'hero.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    run("INSERT INTO media(file, mime, name, size, created_at) VALUES('hero.png', 'image/png', 'hero.png', 8, 0)");
    const id = template({ status: 'DRAFT', name: 'hero', components: comps({ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Look' }), header_media: 'hero.png' });
    const m = meta((c) => (c.url.includes('/APP1/uploads') ? { id: 'upload:XYZ' } : c.url.includes('upload:XYZ') ? { h: '4::HANDLE' } : { id: 'E1', status: 'PENDING' }));
    try {
      const r = await submit(id);
      assert.equal(r.statusCode, 200, r.body);
      const start = m.calls.find((c) => c.url.includes('/APP1/uploads'))!;
      assert.match(start.url, /file_type=image(%2F|\/)png/);
      const put = m.calls.find((c) => c.url.includes('upload:XYZ'))!;
      assert.equal(put.headers.authorization, 'OAuth tok');
      assert.equal(put.headers.file_offset, '0');
      const body = m.calls.find((c) => c.url.endsWith('/message_templates'))!.body;
      assert.deepEqual(body.components[0], { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['4::HANDLE'] } });
    } finally { m.restore(); }
  });

  it('asks for the app id when a media header needs it', async () => {
    run("UPDATE channels SET config = ? WHERE id = ?", JSON.stringify({ phoneNumberId: '1', wabaId: 'W1', accessToken: 'tok', appSecret: 's' }), channel);
    const id = template({ status: 'DRAFT', components: comps({ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'x' }), header_media: 'hero.png' });
    const r = await submit(id);
    assert.equal(r.statusCode, 400);
    assert.match(r.json().error, /app id/i);
  });

  it("passes on Meta's reason when it rejects", async () => {
    const id = template({ status: 'DRAFT', name: 'bad', components: comps({ type: 'BODY', text: 'x' }) });
    const m = meta(() => new Response(JSON.stringify({ error: { message: 'Invalid parameter', error_user_msg: 'Body text is too short.', code: 100 } }), { status: 400 }));
    try {
      const r = await submit(id);
      assert.equal(r.statusCode, 502);
      assert.match(r.json().error, /Body text is too short/);
    } finally { m.restore(); }
  });

  it('keeps old templates submitting as before', async () => {
    const id = template({ status: 'DRAFT', name: 'old', header: 'Hello', body: 'Hi {{1}}', footer: 'Bye', buttons: '["Yes"]', variables: '["first_name"]' });
    const m = meta(() => ({ id: 'E2', status: 'PENDING' }));
    try {
      await submit(id);
      const body = m.calls.find((c) => c.url.endsWith('/message_templates'))!.body;
      assert.deepEqual(body.components.map((c: any) => c.type), ['HEADER', 'BODY', 'FOOTER', 'BUTTONS']);
      assert.deepEqual(body.components[3].buttons, [{ type: 'QUICK_REPLY', text: 'Yes' }]);
    } finally { m.restore(); }
  });
});

describe('creating and viewing', () => {
  it('saves components and mapping, and returns them parsed', async () => {
    const admin = await login('demo@tripletick.local');
    const c = comps({ type: 'BODY', text: 'Hi {{1}}' });
    const created = (await api(admin, 'POST', '/api/templates', { name: 'n1', body: 'Hi {{1}}', components: c, mapping: { 'body.1': { field: 'first_name', fallback: 'there' } } })).json();
    const list = (await api(admin, 'GET', '/api/templates')).json();
    const t = list.find((x: any) => x.id === created.id);
    assert.deepEqual(t.components, c);
    assert.deepEqual(t.mapping, { 'body.1': { field: 'first_name', fallback: 'there' } });
    assert.deepEqual(all('SELECT 1 FROM templates WHERE id = ?', created.id).length, 1);
  });
});

describe('broadcast preview', () => {
  it('renders three real recipients and counts people with missing values', async () => {
    const admin = await login('demo@tripletick.local');
    run('DELETE FROM contacts WHERE id != ?', contactId);
    for (const [name, city] of [['Ann Lee', 'Oslo'], ['Bo Kim', 'Rome'], ['Cy Dun', ''], ['Di Fox', '']]) {
      insert("INSERT INTO contacts(name, phone, opted_in, fields, created_at) VALUES(?, ?, 1, ?, 0)", name, `+1555${Math.floor(Math.random() * 1e7)}`, JSON.stringify(city ? { city } : {}));
    }
    const id = template({ components: comps({ type: 'BODY', text: 'Hi {{1}}, how is {{2}}?' }), mapping: { 'body.1': { field: 'first_name' }, 'body.2': { field: 'city' } } });
    const r = (await api(admin, 'POST', '/api/broadcasts/preview', { templateId: id })).json();
    assert.equal(r.samples.length, 3);
    assert.ok(r.samples.every((s: any) => typeof s.text === 'string' && s.name));
    assert.equal(r.willSend, 5);
    assert.equal(r.missing, 2, 'Cy and Di have no city');
    assert.ok(r.samples.some((s: any) => /Haifa|Oslo|Rome/.test(s.text)));
  });
});
