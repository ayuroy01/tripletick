import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import type { ServerResponse } from 'node:http';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { admins, anyone, cookieToken, fail, HttpError, leads, setCookie, simulatorGuard } from './http.ts';
import { aiMode, magicReplies, rewrite, summarize } from './ai.ts';
import { botJourney, overview, parseCsv, toCsv } from './analytics.ts';
import {
  API_SCOPES, canSeeConversation, createApiKey, createSession, destroySession, hashPassword, publicUser, teamIds,
  verifyPassword, visibilityClause, type Scope, type User,
} from './auth.ts';
import { broadcastStatsAll, launch, previewAudience, retarget, segmentContacts, type Rule } from './broadcasts.ts';
import { channelConfig, getChannel, publicChannel, type Channel } from './channels/index.ts';
import { fetchTemplates, submitTemplate, subscribeApp, uploadSample, type WhatsAppConfig } from './channels/whatsapp.ts';
import { channelHealth, checkCredentials, clearHealthCache } from './channel-health.ts';
import { breakSimulator } from './channels/simulator.ts';
import { mediaHeaderFormat, submissionComponents } from './templates.ts';
import { config } from './config.ts';
import { all, audit, DEFAULT_SETTINGS, get, getSettings, insert, parse, run, setSetting, tx } from './db.ts';
import { publish, subscribe, type LiveEvent } from './events.ts';
import { checkOutboundUrl } from './netguard.ts';
import { sealSecret } from './secrets.ts';
import { setupCodeMatches, setupCodeRequired } from './setup.ts';
import { checkLogin, checkSetup, loginFailed, loginSucceeded, setupFailed } from './throttle.ts';
import { hiddenFields, hideFields, maskCards, maskEmail, maskPhone, masks, redactFor, shownPhone } from './privacy.ts';
import { canonicalMime, detectMedia, isInline, MAX_UPLOAD, mimeOfExt, parseRange, saveMedia, sameKind, uploadExt } from './media.ts';
import { recordConversion } from './connectors.ts';
import { ACHIEVEMENTS, awardResolve } from './gamification.ts';
import { addNote, addSystemNote, applyStatus, assign, ensureConversation, normalizePhone, receiveInbound, send, SendBlocked, upsertContact, windowOpen, hasPhone, markInboundRead, receiveReaction, sendReaction, type Draft } from './messaging.ts';


export { maskCards, maskEmail, maskPhone, masks, hiddenFields, shownPhone };

function viewContact(u: User, c: any) {
  const out = { ...c, tags: parse(c.tags, []), fields: hideFields(u, parse(c.fields, {})) };
  out.phone = shownPhone(u, c);
  if (masks(u)) out.email = maskEmail(c.email);
  return out;
}

/** A file is for its uploader, for admins, and for anyone who can see a chat it appears in. */
function canFetchFile(u: User, file: string) {
  if (u.role === 'admin') return true;
  if (get<{ user_id: number | null }>('SELECT user_id FROM media WHERE file = ?', file)?.user_id === u.id) return true;
  return all<{ conversation_id: number }>("SELECT DISTINCT conversation_id FROM messages WHERE json_extract(payload, '$.mediaFile') = ?", file)
    .some((m) => canSeeConversation(u, m.conversation_id));
}

const viewMessage = redactFor;

/**
 * Who may see a contact: anyone who can see one of their chats. A contact with no chats yet
 * belongs to nobody, like an unassigned chat, so the team can start one.
 */
export function contactVisibilityClause(u: User): { sql: string; params: number[] } {
  if (u.role === 'admin') return { sql: '1 = 1', params: [] };
  const v = visibilityClause(u);
  return {
    sql: `(NOT EXISTS (SELECT 1 FROM conversations c WHERE c.contact_id = k.id) OR EXISTS (SELECT 1 FROM conversations c WHERE c.contact_id = k.id AND ${v.sql}))`,
    params: v.params,
  };
}

function canSeeContact(u: User, contactId: number) {
  const v = contactVisibilityClause(u);
  return !!get(`SELECT 1 FROM contacts k WHERE k.id = ? AND ${v.sql}`, contactId, ...v.params);
}

function conversationRow(u: User, c: any) {
  const { k_name, k_phone, k_username, k_tags, assignee_name, channel_name, ...rest } = c;
  return {
    ...rest,
    last_preview: masks(u) ? maskCards(c.last_preview) : c.last_preview,
    contact: { name: k_name, phone: shownPhone(u, { phone: k_phone, username: k_username }), tags: parse(k_tags, []) },
    assignee_name, channel_name, window_open: windowOpen(c), awaiting_reply: (c.last_inbound_at ?? 0) > (c.last_outbound_at ?? 0),
  };
}

const CONV_SELECT = `SELECT c.*, k.name k_name, k.phone k_phone, k.username k_username, k.tags k_tags, u.name assignee_name, ch.name channel_name
  FROM conversations c JOIN contacts k ON k.id = c.contact_id LEFT JOIN users u ON u.id = c.assignee_id JOIN channels ch ON ch.id = c.channel_id`;

export function seeConversation(req: FastifyRequest) {
  const id = Number((req.params as any).id);
  if (!canSeeConversation(req.user, id)) fail(404, 'Conversation not found');
  return id;
}

/** The chat as the model gets it: exactly what this person could see themselves, and nothing more. */
const lines = (u: User, id: number) =>
  all('SELECT direction, kind, body, payload FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 60', id).reverse()
    .map((m) => { const v = redactFor(u, m); return { direction: v.direction, kind: v.kind, body: v.body }; });

export function crud(app: FastifyInstance, path: string, table: string, cols: string[], guard = leads, map: (r: any) => any = (r) => r) {
  app.get(`/api/${path}`, { preHandler: anyone }, () => all(`SELECT * FROM ${table} ORDER BY id DESC`).map(map));
  const encode = (b: any, c: string) => (b[c] !== null && typeof b[c] === 'object' ? JSON.stringify(b[c]) : b[c]);
  app.post(`/api/${path}`, { preHandler: guard }, (req) => {
    const b = req.body as any;
    const used = cols.filter((c) => b[c] !== undefined);
    const hasCreated = !!get(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'created_at'`);
    const names = [...used, ...(hasCreated ? ['created_at'] : [])];
    const id = insert(
      `INSERT INTO ${table}(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`,
      ...used.map((c) => encode(b, c)), ...(hasCreated ? [Date.now()] : []),
    );
    audit(req.user, `${table}.create`, String(id));
    return map(get(`SELECT * FROM ${table} WHERE id = ?`, id));
  });
  app.patch(`/api/${path}/:id`, { preHandler: guard }, (req) => {
    const b = req.body as any;
    const id = Number((req.params as any).id);
    const used = cols.filter((c) => b[c] !== undefined);
    if (used.length) run(`UPDATE ${table} SET ${used.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...used.map((c) => encode(b, c)), id);
    audit(req.user, `${table}.update`, String(id));
    return map(get(`SELECT * FROM ${table} WHERE id = ?`, id) ?? fail(404, 'Not found'));
  });
  app.delete(`/api/${path}/:id`, { preHandler: guard }, (req) => {
    const id = Number((req.params as any).id);
    run(`DELETE FROM ${table} WHERE id = ?`, id);
    audit(req.user, `${table}.delete`, String(id));
    return { ok: true };
  });
}

const liveStreams = new Set<ServerResponse>();
/** Open event streams never end by themselves, and a server can't finish closing while any are open. */
export function closeLiveStreams() {
  for (const res of liveStreams) res.end();
  liveStreams.clear();
}

export function registerRoutes(app: FastifyInstance) {
  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof SendBlocked) return reply.status(422).send({ error: err.message, code: err.code });
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    if (/constraint failed/i.test(err.message ?? '')) return reply.status(409).send({ error: 'That is already in use, or something else still depends on it' });
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.message });
    app.log.error(err);
    return reply.status(500).send({ error: 'Something went wrong on the server' });
  });

  // --- Auth ---
  app.get('/api/auth/state', () => {
    const needsSetup = !get('SELECT 1 FROM users LIMIT 1');
    return { needsSetup, needsCode: needsSetup && setupCodeRequired(), demo: config.demo };
  });

  app.post('/api/auth/setup', (req, reply) => {
    if (get('SELECT 1 FROM users LIMIT 1')) fail(409, 'This workspace is already set up');
    // Whoever reaches a fresh install first would own it, so the first admin must show the code from the server log.
    checkSetup(req.ip);
    const { name, email, password, setupCode, practicePhone } = req.body as any;
    if (setupCodeRequired() && !setupCodeMatches(setupCode)) {
      setupFailed(req.ip);
      fail(403, 'That setup code is not right. It is printed in the server log when Triple Tick starts.');
    }
    if (!name || !email || String(password ?? '').length < 8) fail(400, 'Name, email and a password of at least 8 characters are required');
    const id = insert("INSERT INTO users(name, email, pass_hash, role, created_at) VALUES(?, ?, ?, 'admin', ?)", name, email, hashPassword(password), Date.now());
    if (practicePhone && !get('SELECT 1 FROM channels LIMIT 1')) {
      insert("INSERT INTO channels(type, name, phone, created_at) VALUES('simulator', 'Simulator', '+10000000000', ?)", Date.now());
    }
    setCookie(reply, createSession(id), 14 * 86400);
    return publicUser(get<User>('SELECT * FROM users WHERE id = ?', id)!);
  });

  app.post('/api/auth/login', (req, reply) => {
    const { email, password } = req.body as any;
    checkLogin(req.ip, String(email));
    const u = get<User & { pass_hash: string }>('SELECT * FROM users WHERE email = ? AND active = 1', String(email));
    if (!u || !verifyPassword(String(password), u.pass_hash)) {
      loginFailed(req.ip, String(email));
      fail(401, 'That email and password combination is not right');
    }
    loginSucceeded(req.ip, String(email));
    setCookie(reply, createSession(u!.id), 14 * 86400);
    audit(u!.id, 'auth.login');
    return publicUser(u!);
  });

  app.post('/api/auth/logout', (req, reply) => {
    const t = cookieToken(req);
    if (t) destroySession(t);
    setCookie(reply, '', 0);
    return { ok: true };
  });

  app.get('/api/me', { preHandler: anyone }, (req) => ({
    ...publicUser(req.user),
    workspace: getSettings().workspace_name, funMode: getSettings().fun_mode, aiMode: aiMode(), demo: config.demo,
  }));

  app.patch('/api/me/prefs', { preHandler: anyone }, (req) => {
    const prefs = { ...parse(req.user.prefs, {}), ...(req.body as object) };
    if (JSON.stringify(prefs).length > 20000) fail(413, 'Preferences are too large');
    run('UPDATE users SET prefs = ? WHERE id = ?', JSON.stringify(prefs), req.user.id);
    return prefs;
  });

  // --- Live events ---
  app.get('/api/events', { preHandler: anyone }, (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const uid = req.user.id;
    const write = (e: LiveEvent) => {
      if ('userId' in e && e.userId !== uid) return;
      reply.raw.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    const off = subscribe(write);
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 25000);
    liveStreams.add(reply.raw);
    req.raw.on('close', () => { off(); clearInterval(ping); liveStreams.delete(reply.raw); });
  });

  // --- Conversations ---
  app.get('/api/conversations', { preHandler: anyone }, (req) => {
    const q = req.query as Record<string, string>;
    const v = visibilityClause(req.user);
    const where = [v.sql];
    const params: (string | number)[] = [...v.params];
    if (q.status && q.status !== 'all') { where.push('c.status = ?'); params.push(q.status); }
    if (q.assignee === 'me') { where.push('c.assignee_id = ?'); params.push(req.user.id); }
    else if (q.assignee === 'none') where.push('c.assignee_id IS NULL');
    else if (q.assignee) { where.push('c.assignee_id = ?'); params.push(Number(q.assignee)); }
    if (q.channel) { where.push('c.channel_id = ?'); params.push(Number(q.channel)); }
    if (q.mood) { where.push('c.mood = ?'); params.push(q.mood); }
    if (q.awaiting === '1') where.push('COALESCE(c.last_inbound_at, 0) > COALESCE(c.last_outbound_at, 0)');
    if (q.breached === '1') where.push('c.sla_breached = 1');
    if (q.tag) { where.push('EXISTS (SELECT 1 FROM json_each(k.tags) j WHERE j.value = ?)'); params.push(q.tag); }
    if (q.q) {
      const like = `%${q.q}%`;
      const agent = req.user.role === 'agent';
      // A masked agent could use message search to read a card number digit by digit, so digit searches find no messages.
      const messageSearch = !(masks(req.user) && q.q.replace(/\D/g, '').length >= 4);
      // Form answers hold what the sensitive-field setting hides, so an agent's search skips them.
      const formClause = agent ? " AND json_extract(m.payload, '$.answers') IS NULL" : '';
      const parts = ['k.name LIKE ?'];
      const p: string[] = [like];
      if (!masks(req.user)) { parts.push('k.phone LIKE ?'); p.push(like); }
      if (messageSearch) { parts.push(`EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.body LIKE ?${formClause})`); p.push(like); }
      where.push(`(${parts.join(' OR ')})`);
      params.push(...p);
    }
    return all(`${CONV_SELECT} WHERE ${where.join(' AND ')} ORDER BY c.last_message_at DESC LIMIT 200`, ...params).map((c) => conversationRow(req.user, c));
  });

  app.get('/api/conversations/:id', { preHandler: anyone }, (req) => {
    const id = seeConversation(req);
    const c = get(`${CONV_SELECT} WHERE c.id = ?`, id);
    const contact = get('SELECT k.* FROM contacts k JOIN conversations c ON c.contact_id = k.id WHERE c.id = ?', id);
    const messages = all(
      'SELECT m.*, u.name user_name FROM messages m LEFT JOIN users u ON u.id = m.user_id WHERE m.conversation_id = ? ORDER BY m.id DESC LIMIT 300', id,
    ).reverse();
    return {
      conversation: conversationRow(req.user, c),
      contact: viewContact(req.user, contact),
      messages: messages.map((m) => viewMessage(req.user, m)),
      reminders: all('SELECT * FROM reminders WHERE conversation_id = ? AND done = 0 ORDER BY due_at', id),
    };
  });

  app.post('/api/conversations/:id/read', { preHandler: anyone }, (req) => {
    const id = seeConversation(req);
    run('UPDATE conversations SET unread = 0 WHERE id = ?', id);
    markInboundRead(id);
    publish({ type: 'conversation', id });
    return { ok: true };
  });

  // Hands the chat back to the bots and the AI.
  app.post('/api/conversations/:id/release', { preHandler: anyone }, (req) => {
    const id = seeConversation(req);
    const c = get<{ assignee_id: number | null }>('SELECT assignee_id FROM conversations WHERE id = ?', id)!;
    if (req.user.role === 'agent' && c.assignee_id && c.assignee_id !== req.user.id) fail(403, 'Only the person handling this chat can hand it back');
    run('UPDATE conversations SET human_until = NULL WHERE id = ?', id);
    if (c.assignee_id) assign(id, null, req.user);
    else publish({ type: 'conversation', id });
    audit(req.user, 'conversation.release', String(id));
    return { ok: true };
  });

  app.post('/api/conversations/:id/messages', { preHandler: anyone }, async (req) => {
    const id = seeConversation(req);
    const b = req.body as any;
    let draft: Draft;
    if (b.templateId) draft = { kind: 'template', templateId: Number(b.templateId) };
    else if (b.mediaFile) {
      const file = basename(String(b.mediaFile));
      if (!existsSync(join(config.mediaDir, file))) fail(400, 'That attachment no longer exists');
      // The stored type is the one we checked at upload. The request's own claim is only a fallback for older files.
      const known = get<{ mime: string }>('SELECT mime FROM media WHERE file = ?', file);
      draft = { kind: 'media', body: String(b.body ?? ''), mediaFile: file, mime: known?.mime ?? String(b.mime), fileName: String(b.fileName ?? file) };
    } else {
      if (!String(b.body ?? '').trim()) fail(400, 'Message is empty');
      draft = { kind: 'text', body: String(b.body) };
    }
    const replyTo = b.replyTo ? Number(b.replyTo) : undefined;
    if (replyTo && !get('SELECT 1 FROM messages WHERE id = ? AND conversation_id = ?', replyTo, id)) fail(400, 'That message is not in this chat');
    return { id: await send(id, draft, { userId: req.user.id, via: req.headers.authorization ? 'api' : 'agent', replyTo }) };
  });

  app.post('/api/messages/:id/reaction', { preHandler: anyone }, async (req) => {
    const messageId = Number((req.params as any).id);
    const m = get<{ conversation_id: number }>('SELECT conversation_id FROM messages WHERE id = ?', messageId);
    if (!m || !canSeeConversation(req.user, m.conversation_id)) fail(404, 'Message not found');
    const emoji = String((req.body as any)?.emoji ?? '');
    if ([...emoji].length > 8) fail(400, 'Pick one emoji');
    await sendReaction(messageId, emoji);
    return { ok: true };
  });

  app.post('/api/conversations/:id/notes', { preHandler: anyone }, (req) => {
    const id = seeConversation(req);
    const { body } = req.body as any;
    if (!String(body ?? '').trim()) fail(400, 'Note is empty');
    return { id: addNote(id, req.user.id, String(body)) };
  });

  app.patch('/api/conversations/:id', { preHandler: anyone }, (req) => {
    const id = seeConversation(req);
    const b = req.body as any;
    if (b.assigneeId !== undefined) {
      const target = b.assigneeId === null ? null : Number(b.assigneeId);
      if (req.user.role === 'agent' && target !== null && target !== req.user.id) fail(403, 'Agents can only assign chats to themselves');
      if (req.user.role === 'manager' && target !== null && !teamIds(req.user.id).includes(target)) fail(403, 'That person is not on your team');
      assign(id, target, req.user);
    }
    if (b.status === 'resolved') {
      run("UPDATE conversations SET status = 'resolved', resolved_at = ?, snooze_until = NULL, human_until = NULL WHERE id = ?", Date.now(), id);
      addSystemNote(id, `Resolved by ${req.user.name}`);
      awardResolve(req.user.id);
    } else if (b.status === 'open') {
      run("UPDATE conversations SET status = 'open', resolved_at = NULL, snooze_until = NULL WHERE id = ?", id);
      addSystemNote(id, `Reopened by ${req.user.name}`);
    } else if (b.status === 'snoozed') {
      run("UPDATE conversations SET status = 'snoozed', snooze_until = ? WHERE id = ?", Number(b.snoozeUntil), id);
      addSystemNote(id, `Snoozed until ${new Date(Number(b.snoozeUntil)).toLocaleString()}`);
    }
    publish({ type: 'conversation', id });
    return { ok: true };
  });

  app.post('/api/conversations/:id/reminders', { preHandler: anyone }, (req) => {
    const id = seeConversation(req);
    const { text, dueAt } = req.body as any;
    return { id: insert('INSERT INTO reminders(conversation_id, user_id, text, due_at) VALUES(?, ?, ?, ?)', id, req.user.id, String(text), Number(dueAt)) };
  });

  app.post('/api/conversations/:id/summary', { preHandler: anyone }, async (req) => {
    const id = seeConversation(req);
    // Not stored: whoever asks gets a summary of only what they may see, and a saved one could hold more.
    return { summary: await summarize(lines(req.user, id)) };
  });

  app.post('/api/conversations/:id/magic-replies', { preHandler: anyone }, async (req) => ({ replies: await magicReplies(lines(req.user, seeConversation(req))) }));

  app.post('/api/ai/rewrite', { preHandler: anyone }, async (req) => {
    const { mode, text, language } = req.body as any;
    return { text: await rewrite(String(mode), String(text), language) };
  });

  // --- Contacts ---
  app.get('/api/contacts', { preHandler: anyone }, (req) => {
    const q = (req.query as any).q as string | undefined;
    const like = `%${q ?? ''}%`;
    const v = contactVisibilityClause(req.user);
    const rows = masks(req.user)
      ? all(`SELECT * FROM contacts k WHERE k.name LIKE ? AND ${v.sql} ORDER BY k.id DESC LIMIT 500`, like, ...v.params)
      : all(`SELECT * FROM contacts k WHERE (k.name LIKE ? OR k.phone LIKE ? OR k.email LIKE ?) AND ${v.sql} ORDER BY k.id DESC LIMIT 500`, like, like, like, ...v.params);
    return rows.map((c) => viewContact(req.user, c));
  });

  app.post('/api/contacts', { preHandler: anyone }, (req) => {
    const b = req.body as any;
    const existed = get<{ id: number }>('SELECT id FROM contacts WHERE phone = ?', normalizePhone(String(b.phone ?? '')));
    // Adding a number that belongs to someone else's customer must not reveal or change their details.
    if (existed && !canSeeContact(req.user, existed.id)) return { id: existed.id, existing: true };
    const id = upsertContact(String(b.phone ?? ''), String(b.name ?? ''));
    // Adding someone who already exists must not wipe their details or override a STOP.
    run(
      "UPDATE contacts SET email = CASE WHEN ? != '' THEN ? ELSE email END, opted_in = CASE WHEN ? AND opted_out_at IS NULL THEN 1 ELSE opted_in END WHERE id = ?",
      String(b.email ?? ''), String(b.email ?? ''), b.optedIn ? 1 : 0, id,
    );
    audit(req.user, 'contacts.create', String(id));
    return viewContact(req.user, get('SELECT * FROM contacts WHERE id = ?', id));
  });

  app.patch('/api/contacts/:id', { preHandler: anyone }, (req) => {
    const id = Number((req.params as any).id);
    const b = req.body as any;
    if (!canSeeContact(req.user, id)) fail(404, 'Contact not found');
    const c = get<any>('SELECT * FROM contacts WHERE id = ?', id) ?? fail(404, 'Contact not found');
    const stored = parse<Record<string, unknown>>(c.fields, {});
    let fields = b.fields && typeof b.fields === 'object' ? b.fields as Record<string, unknown> : stored;
    // Someone who can't see a sensitive field can't change or remove it either.
    const hidden = hiddenFields(req.user);
    if (hidden.size) {
      fields = Object.fromEntries(Object.entries(fields).filter(([k]) => !hidden.has(k.toLowerCase())));
      for (const [k, v] of Object.entries(stored)) if (hidden.has(k.toLowerCase())) fields[k] = v;
    }
    run(
      'UPDATE contacts SET name = ?, tags = ?, fields = ?, email = ? WHERE id = ?',
      b.name ?? c.name, JSON.stringify(b.tags ?? parse(c.tags, [])), JSON.stringify(fields),
      masks(req.user) ? c.email : (b.email ?? c.email), id,
    );
    // Only the customer can undo a STOP, by replying START.
    if (b.optedIn !== undefined && req.user.role !== 'agent') run('UPDATE contacts SET opted_in = ? WHERE id = ? AND opted_out_at IS NULL', b.optedIn ? 1 : 0, id);
    for (const conv of all<{ id: number }>('SELECT id FROM conversations WHERE contact_id = ?', id)) publish({ type: 'conversation', id: conv.id });
    return viewContact(req.user, get('SELECT * FROM contacts WHERE id = ?', id));
  });

  app.delete('/api/contacts/:id', { preHandler: leads }, (req) => {
    const id = Number((req.params as any).id);
    run('DELETE FROM contacts WHERE id = ?', id);
    audit(req.user, 'contacts.delete', String(id));
    return { ok: true };
  });

  app.post('/api/contacts/import', { preHandler: leads }, (req) => {
    const { csv, optedIn } = req.body as any;
    const rows = parseCsv(String(csv ?? ''));
    let imported = 0, skipped = 0;
    tx(() => {
      for (const r of rows) {
        if (!normalizePhone(r.phone ?? '')) { skipped++; continue; }
        const { name = '', phone, email = '', tags = '', ...fields } = r;
        const id = upsertContact(phone, name);
        const existing = get<any>('SELECT * FROM contacts WHERE id = ?', id);
        const merged = [...new Set([...parse<string[]>(existing.tags, []), ...tags.split(/[;|]/).map((t) => t.trim()).filter(Boolean)])];
        run(
          'UPDATE contacts SET email = ?, tags = ?, fields = ?, opted_in = CASE WHEN ? AND opted_out_at IS NULL THEN 1 ELSE opted_in END WHERE id = ?',
          email || existing.email, JSON.stringify(merged), JSON.stringify({ ...parse(existing.fields, {}), ...fields }), optedIn ? 1 : 0, id,
        );
        imported++;
      }
    });
    audit(req.user, 'contacts.import', `${imported} rows`);
    return { imported, skipped };
  });

  app.get('/api/contacts/export', { preHandler: leads }, (req, reply) => {
    audit(req.user, 'contacts.export');
    const rows = all<any>('SELECT name, phone, email, tags, opted_in, opted_out_at FROM contacts').map((c) => ({ ...c, phone: hasPhone(c.phone) ? c.phone : '', tags: parse<string[]>(c.tags, []).join(';') }));
    return reply.header('content-type', 'text/csv').header('content-disposition', 'attachment; filename="contacts.csv"').send(toCsv(rows));
  });

  app.post('/api/contacts/:id/conversation', { preHandler: anyone }, (req) => {
    const contactId = Number((req.params as any).id);
    const channel = getChannel(Number((req.body as any).channelId)) ?? fail(400, 'Pick a channel');
    if (!canSeeContact(req.user, contactId)) fail(404, 'Contact not found');
    return { id: ensureConversation(contactId, channel.id) };
  });

  // --- Templates ---
  const viewTemplate = (t: any) => ({ ...t, buttons: parse(t.buttons, []), variables: parse(t.variables, []), components: parse(t.components, []), mapping: parse(t.mapping, {}) });
  crud(app, 'templates', 'templates', ['name', 'language', 'category', 'header', 'body', 'footer', 'buttons', 'variables', 'components', 'mapping', 'header_media', 'channel_id'], leads, viewTemplate);

  app.post('/api/templates/:id/submit', { preHandler: leads }, async (req) => {
    const id = Number((req.params as any).id);
    const t = get<any>('SELECT * FROM templates WHERE id = ?', id) ?? fail(404, 'Template not found');
    const channel = t.channel_id ? getChannel(t.channel_id) : undefined;
    if (channel?.type === 'whatsapp_cloud') {
      const cfg = channelConfig<WhatsAppConfig>(channel);
      let headerHandle: string | undefined;
      if (mediaHeaderFormat(t)) {
        if (!cfg.appId) fail(400, 'Add the Meta app id to this channel first: Meta needs it to take the sample file for the header.');
        const file = t.header_media && get<{ mime: string; name: string }>('SELECT mime, name FROM media WHERE file = ?', t.header_media);
        if (!file) fail(400, 'Pick a sample picture, video or document for the header first.');
        headerHandle = await uploadSample(cfg, { path: join(config.mediaDir, t.header_media), mime: (file as any).mime, name: (file as any).name ?? t.header_media })
          .catch((e) => fail(502, `Meta would not take the sample file: ${e.message}`));
      }
      const { components, named } = submissionComponents(t, { headerHandle });
      const res = await submitTemplate(cfg, { name: t.name, language: t.language, category: t.category, components, named })
        .catch((e) => fail(502, `Meta rejected the template: ${e.message}`));
      run('UPDATE templates SET status = ?, external_id = ? WHERE id = ?', res.status ?? 'PENDING', res.id ?? null, id);
    } else {
      run("UPDATE templates SET status = 'APPROVED' WHERE id = ?", id); // the simulator has no review queue
    }
    audit(req.user, 'templates.submit', String(id));
    return viewTemplate(get('SELECT * FROM templates WHERE id = ?', id));
  });

  app.post('/api/channels/:id/sync-templates', { preHandler: leads }, async (req) => {
    const id = Number((req.params as any).id);
    const channel = getChannel(id) ?? fail(404, 'Channel not found');
    if (channel.type !== 'whatsapp_cloud') fail(400, 'Only WhatsApp channels have templates to sync');
    const remote = await fetchTemplates(channelConfig<WhatsAppConfig>(channel)).catch((e) => fail(502, e.message));
    tx(() => {
      const seen = new Set<string>();
      for (const r of remote) {
        const part = (type: string) => r.components?.find((c: any) => c.type === type);
        const body = part('BODY')?.text ?? '';
        const header = part('HEADER')?.format && part('HEADER').format !== 'TEXT' ? '' : part('HEADER')?.text ?? '';
        const footer = part('FOOTER')?.text ?? '';
        const buttons = JSON.stringify((part('BUTTONS')?.buttons ?? []).map((b: any) => b.text).filter(Boolean));
        const components = JSON.stringify(r.components ?? []);
        const quality = r.quality_score?.score ?? null;
        seen.add(`${r.name}\u0000${r.language}`);
        const found = get<{ id: number }>('SELECT id FROM templates WHERE channel_id = ? AND name = ? AND language = ?', id, r.name, r.language);
        // Everything Meta owns is refreshed. `mapping` and `variables` are ours, so a sync never touches them.
        if (found) {
          run('UPDATE templates SET status = ?, external_id = ?, category = ?, header = ?, body = ?, footer = ?, buttons = ?, components = ?, quality = ? WHERE id = ?',
            r.status, r.id, r.category, header, body, footer, buttons, components, quality, found.id);
        } else {
          insert(
            'INSERT INTO templates(name, language, category, header, body, footer, buttons, variables, components, quality, status, channel_id, external_id, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
            r.name, r.language, r.category, header, body, footer, buttons, '[]', components, quality, r.status, id, r.id, Date.now(),
          );
        }
      }
      // A template Meta no longer lists was deleted there. Local drafts never reached Meta (no external id), so they stay.
      for (const t of all<{ id: number; name: string; language: string }>("SELECT id, name, language FROM templates WHERE channel_id = ? AND external_id IS NOT NULL AND status != 'DELETED'", id)) {
        if (!seen.has(`${t.name}\u0000${t.language}`)) run("UPDATE templates SET status = 'DELETED' WHERE id = ?", t.id);
      }
    });
    return { synced: remote.length };
  });

  crud(app, 'quick-replies', 'quick_replies', ['shortcut', 'body'], leads);

  crud(app, 'forms', 'forms', ['name', 'body', 'cta', 'fields', 'meta_flow_id', 'screen'], leads, (f) => ({ ...f, fields: parse(f.fields, []) }));
  app.post('/api/conversations/:id/form', { preHandler: anyone }, async (req) => ({
    id: await send(seeConversation(req), { kind: 'form', formId: Number((req.body as any).formId) }, { userId: req.user.id }),
  }));

  app.post('/api/conversations/:id/conversion', { preHandler: anyone }, async (req) => {
    const id = seeConversation(req);
    const b = req.body as any;
    const value = Number(b.value ?? 0);
    if (!Number.isFinite(value) || value < 0) fail(400, 'Enter a valid amount');
    const contact = get<{ contact_id: number }>('SELECT contact_id FROM conversations WHERE id = ?', id)!;
    audit(req.user, 'conversions.create', `conversation:${id}`);
    return recordConversion({ conversationId: id, contactId: contact.contact_id, eventName: String(b.eventName || 'Purchase'), value, currency: String(b.currency || 'USD').toUpperCase(), source: 'agent' });
  });

  // --- Segments ---
  const viewSegment = (s: any) => ({ ...s, rules: parse<Rule[]>(s.rules, []), size: segmentContacts(s.id).length });
  crud(app, 'segments', 'segments', ['name', 'match', 'rules'], leads, viewSegment);

  // --- Saved views ---
  app.get('/api/views', { preHandler: anyone }, (req) =>
    all('SELECT * FROM views WHERE user_id = ?', req.user.id).map((v) => ({ ...v, filters: parse(v.filters, {}) })));
  app.post('/api/views', { preHandler: anyone }, (req) => {
    const { name, filters } = req.body as any;
    return { id: insert('INSERT INTO views(user_id, name, filters) VALUES(?, ?, ?)', req.user.id, String(name), JSON.stringify(filters ?? {})) };
  });
  app.delete('/api/views/:id', { preHandler: anyone }, (req) => {
    run('DELETE FROM views WHERE id = ? AND user_id = ?', Number((req.params as any).id), req.user.id);
    return { ok: true };
  });

  // --- Broadcasts ---
  app.get('/api/broadcasts', { preHandler: leads }, () => {
    const stats = broadcastStatsAll();
    return all('SELECT b.*, t.name template_name, s.name segment_name FROM broadcasts b JOIN templates t ON t.id = b.template_id LEFT JOIN segments s ON s.id = b.segment_id ORDER BY b.id DESC')
      .map((b: any) => ({ ...b, stats: stats.get(b.id) ?? { total: 0, skipped: 0, pending: 0, unknown: 0, failed: 0, sent: 0, delivered: 0, read: 0, acted: 0 } }));
  });

  // Who a broadcast would reach, before anyone commits to it. Uses the same rules as launch.
  app.post('/api/broadcasts/preview', { preHandler: leads }, (req) => previewAudience((req.body as any)?.segmentId ? Number((req.body as any).segmentId) : null, (req.body as any)?.templateId ? Number((req.body as any).templateId) : null));

  app.post('/api/broadcasts', { preHandler: leads }, (req) => {
    const b = req.body as any;
    if (!b.name || !b.templateId || !b.channelId) fail(400, 'Name, template and channel are required');
    const id = insert(
      'INSERT INTO broadcasts(name, template_id, channel_id, segment_id, status, scheduled_at, created_by, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
      b.name, Number(b.templateId), Number(b.channelId), b.segmentId ? Number(b.segmentId) : null,
      b.scheduledAt ? 'scheduled' : 'draft', b.scheduledAt ? Number(b.scheduledAt) : null, req.user.id, Date.now(),
    );
    audit(req.user, 'broadcasts.create', String(id));
    if (!b.scheduledAt) { try { launch(id); } catch (e) { run('DELETE FROM broadcasts WHERE id = ?', id); fail(400, (e as Error).message); } }
    return { id };
  });

  app.post('/api/broadcasts/:id/cancel', { preHandler: leads }, (req) => {
    const id = Number((req.params as any).id);
    run("UPDATE broadcasts SET status = 'cancelled' WHERE id = ? AND status IN ('scheduled', 'sending', 'paused')", id);
    run("UPDATE broadcast_recipients SET state = 'skipped', reason = 'cancelled' WHERE broadcast_id = ? AND state = 'pending'", id);
    publish({ type: 'broadcast', id });
    return { ok: true };
  });

  const BROADCAST_STATUS = [['pause', 'sending', 'paused'], ['resume', 'paused', 'sending']] as const;
  for (const [action, from, to] of BROADCAST_STATUS) {
    app.post(`/api/broadcasts/:id/${action}`, { preHandler: leads }, (req) => {
      const id = Number((req.params as any).id);
      if (!get('SELECT 1 FROM broadcasts WHERE id = ?', id)) fail(404, 'Broadcast not found');
      if (!run('UPDATE broadcasts SET status = ? WHERE id = ? AND status = ?', to, id, from).changes) fail(409, `Only a ${from} broadcast can be ${action}d`);
      audit(req.user, `broadcasts.${action}`, String(id));
      publish({ type: 'broadcast', id });
      return { ok: true };
    });
  }

  app.post('/api/broadcasts/:id/retarget', { preHandler: leads }, (req) => {
    const { audience, templateId } = req.body as any;
    try {
      return { id: retarget(Number((req.params as any).id), String(audience), Number(templateId), req.user.id) };
    } catch (e) {
      return fail(400, (e as Error).message);
    }
  });

  app.get('/api/broadcasts/:id/skipped', { preHandler: leads }, (req) =>
    all("SELECT reason, COUNT(*) n FROM broadcast_recipients WHERE broadcast_id = ? AND state IN ('skipped','failed') GROUP BY reason", Number((req.params as any).id)));

  // --- Bots ---
  const viewBot = (b: any) => ({ ...b, trigger: parse(b.trigger, {}), graph: parse(b.graph, { nodes: [], edges: [] }) });
  crud(app, 'bots', 'bots', ['name', 'enabled', 'trigger', 'graph'], leads, viewBot);
  app.get('/api/bots/:id/journey', { preHandler: leads }, (req) => botJourney(Number((req.params as any).id)));

  crud(app, 'knowledge', 'knowledge', ['title', 'content'], leads);

  // --- Analytics and fun ---
  app.get('/api/analytics', { preHandler: leads }, (req) => overview(Math.min(Number((req.query as any).days) || 14, 365)));
  app.get('/api/analytics/agents.csv', { preHandler: leads }, (req, reply) =>
    reply.header('content-type', 'text/csv').header('content-disposition', 'attachment; filename="agents.csv"')
      .send(toCsv(overview(Math.min(Number((req.query as any).days) || 14, 365)).agents)));

  app.get('/api/leaderboard', { preHandler: anyone }, () => ({
    enabled: getSettings().fun_mode,
    catalog: ACHIEVEMENTS,
    users: all<any>('SELECT id, name, xp, streak FROM users WHERE active = 1 ORDER BY xp DESC').map((u) => ({
      ...u, achievements: all<{ key: string }>('SELECT key FROM achievements WHERE user_id = ?', u.id).map((a) => a.key),
    })),
  }));

  // --- Admin ---
  app.get('/api/settings', { preHandler: anyone }, (req) => {
    const s = getSettings();
    // Agents need only what the inbox itself uses. Managers see the Settings and Knowledge pages, which read everything.
    if (req.user.role !== 'agent') return s;
    return { workspace_name: s.workspace_name, fun_mode: s.fun_mode, sla_minutes: s.sla_minutes, working_hours: s.working_hours };
  });
  app.patch('/api/settings', { preHandler: admins }, (req) => {
    const defaults = DEFAULT_SETTINGS as Record<string, unknown>;
    const changes = Object.entries(req.body as object).filter(([k]) => k in defaults);
    for (const [k, v] of changes) {
      if (Array.isArray(defaults[k]) !== Array.isArray(v) || typeof defaults[k] !== typeof v || v === null) fail(400, `Invalid value for ${k}`);
    }
    for (const [k, v] of changes) setSetting(k, k === 'sensitive_fields' ? (v as unknown[]).map(String).filter(Boolean) : v);
    audit(req.user, 'settings.update');
    return getSettings();
  });

  app.get('/api/users', { preHandler: anyone }, (req) => all<User>('SELECT * FROM users ORDER BY name').map((u) => {
    const { prefs, ...rest } = publicUser(u);
    return req.user.role === 'agent' ? { id: rest.id, name: rest.name, role: rest.role, active: rest.active } : rest;
  }));

  app.post('/api/users', { preHandler: admins }, (req) => {
    const b = req.body as any;
    if (!b.name || !b.email || String(b.password ?? '').length < 8) fail(400, 'Name, email and a password of at least 8 characters are required');
    if (get('SELECT 1 FROM users WHERE email = ?', b.email)) fail(409, 'That email is already in use');
    const id = insert(
      'INSERT INTO users(name, email, phone, pass_hash, role, manager_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
      b.name, b.email, b.phone ?? null, hashPassword(b.password), ['admin', 'manager', 'agent'].includes(b.role) ? b.role : 'agent', b.managerId ?? null, Date.now(),
    );
    audit(req.user, 'users.create', String(id));
    return { id };
  });

  app.patch('/api/users/:id', { preHandler: admins }, (req) => {
    const id = Number((req.params as any).id);
    const b = req.body as any;
    const u = get<any>('SELECT * FROM users WHERE id = ?', id) ?? fail(404, 'User not found');
    if (b.managerId && teamIds(id).includes(Number(b.managerId))) fail(400, 'That would create a reporting loop');
    if (id === req.user.id && (b.active === 0 || (b.role && b.role !== 'admin'))) fail(400, "You can't remove your own admin access");
    run(
      'UPDATE users SET role = ?, manager_id = ?, active = ?, phone = ? WHERE id = ?',
      b.role ?? u.role, b.managerId === undefined ? u.manager_id : b.managerId, b.active ?? u.active, b.phone ?? u.phone, id,
    );
    if (b.active === 0) run('DELETE FROM sessions WHERE user_id = ?', id);
    audit(req.user, 'users.update', String(id));
    return { ok: true };
  });

  app.get('/api/channels', { preHandler: anyone }, (req) =>
    all<Channel>('SELECT * FROM channels ORDER BY id').map((c) => (req.user.role === 'admin' ? publicChannel(c) : { id: c.id, type: c.type, name: c.name, phone: c.phone, enabled: c.enabled })));

  // Is this channel working, in words an owner can act on? Cached for a minute.
  app.get('/api/channels/:id/health', { preHandler: admins }, async (req) => {
    const c = getChannel(Number((req.params as any).id)) ?? fail(404, 'Channel not found');
    if (c.type !== 'whatsapp_cloud') fail(404, 'Only WhatsApp channels have a health page');
    const checks = await channelHealth(c);
    // The newest customer message in the last half hour, so the setup wizard can offer a test reply to it.
    const testChat = get<{ id: number }>("SELECT id FROM conversations WHERE channel_id = ? AND last_inbound_at > ? ORDER BY last_inbound_at DESC LIMIT 1", c.id, Date.now() - 30 * 60e3);
    return { checks, alert: c.alert ?? null, testChat: testChat?.id ?? null };
  });

  app.post('/api/channels/:id/subscribe', { preHandler: admins }, async (req) => {
    const c = getChannel(Number((req.params as any).id)) ?? fail(404, 'Channel not found');
    if (c.type !== 'whatsapp_cloud') fail(404, 'Only WhatsApp channels can be subscribed');
    await subscribeApp(channelConfig<WhatsAppConfig>(c)).catch((e) => fail(502, `Meta would not subscribe the app: ${e.message}`));
    clearHealthCache(c.id);
    audit(req.user, 'channels.subscribe', String(c.id));
    return { ok: true };
  });

  // Try credentials before they are saved, so a typo is caught on the first screen of the wizard.
  app.post('/api/channels/check', { preHandler: admins }, async (req) => {
    const b = ((req.body as any)?.config ?? {}) as Record<string, string>;
    for (const k of ['phoneNumberId', 'wabaId']) if (!/^\d{5,25}$/.test(String(b[k] ?? ''))) fail(400, `${k === 'wabaId' ? 'The WhatsApp Business Account ID' : 'The phone number ID'} should be a long number from Meta.`);
    if (b.appId && !/^\d{5,25}$/.test(String(b.appId))) fail(400, 'The Meta app ID should be a long number.');
    if (!b.accessToken) fail(400, 'Paste the access token.');
    return { checks: await checkCredentials({ phoneNumberId: b.phoneNumberId, wabaId: b.wabaId, accessToken: b.accessToken, appSecret: b.appSecret ?? '', verifyToken: '', appId: b.appId }) };
  });

  app.post('/api/channels', { preHandler: admins }, (req) => {
    const b = req.body as any;
    if (!['simulator', 'whatsapp_cloud'].includes(b.type)) fail(400, 'Unknown channel type');
    const id = insert('INSERT INTO channels(type, name, phone, config, created_at) VALUES(?, ?, ?, ?, ?)', b.type, String(b.name), String(b.phone ?? ''), sealSecret(JSON.stringify(b.config ?? {})), Date.now());
    audit(req.user, 'channels.create', String(id));
    return publicChannel(getChannel(id)!);
  });

  app.patch('/api/channels/:id', { preHandler: admins }, (req) => {
    const id = Number((req.params as any).id);
    const c = getChannel(id) ?? fail(404, 'Channel not found');
    const b = req.body as any;
    const merged: Record<string, unknown> = { ...channelConfig(c) };
    for (const [k, v] of Object.entries(b.config ?? {})) if (v !== '' && typeof v === 'string') merged[k] = v; // blank keeps the stored secret
    run('UPDATE channels SET name = ?, phone = ?, enabled = ?, config = ? WHERE id = ?', b.name ?? c.name, b.phone ?? c.phone, b.enabled ?? c.enabled, sealSecret(JSON.stringify(merged)), id);
    audit(req.user, 'channels.update', String(id));
    return publicChannel(getChannel(id)!);
  });

  app.get('/api/api-keys', { preHandler: admins }, () =>
    all('SELECT id, name, prefix, scopes, expires_at, created_at, last_used_at FROM api_keys ORDER BY id DESC').map((k: any) => ({ ...k, scopes: parse(k.scopes, []) })));
  app.post('/api/api-keys', { preHandler: admins }, (req) => {
    // A leaked key must not be able to mint a replacement that outlives its revocation.
    if (req.user.apiKey) fail(403, 'API keys cannot create other API keys');
    const b = req.body as any;
    const scopes = Array.isArray(b.scopes) ? [...new Set(b.scopes.map(String))] : [];
    if (!scopes.length || scopes.some((x) => !(API_SCOPES as readonly string[]).includes(x as string))) fail(400, `Pick at least one scope from: ${API_SCOPES.join(', ')}`);
    const days = Number(b.expiresInDays ?? 0);
    if (!Number.isFinite(days) || days < 0) fail(400, 'Expiry must be a number of days, or 0 for never');
    const name = String(b.name || 'API key').slice(0, 80);
    const created = createApiKey(name, scopes as Scope[], req.user.id, days ? Date.now() + days * 864e5 : null);
    audit(req.user, 'api_keys.create', `${name} [${scopes.join(', ')}]`);
    return created;
  });
  app.delete('/api/api-keys/:id', { preHandler: admins }, (req) => {
    run('DELETE FROM api_keys WHERE id = ?', Number((req.params as any).id));
    audit(req.user, 'api_keys.delete');
    return { ok: true };
  });

  app.get('/api/webhooks', { preHandler: admins }, () => all('SELECT id, url, events, enabled, last_status FROM webhooks').map((w: any) => ({ ...w, events: parse(w.events, []) })));
  app.post('/api/webhooks', { preHandler: admins }, async (req) => {
    const b = req.body as any;
    const url = await checkOutboundUrl(String(b.url ?? '')).catch((e) => fail(400, e.message));
    const secret = randomBytes(24).toString('base64url');
    audit(req.user, 'webhooks.create', url.host);
    return { id: insert('INSERT INTO webhooks(url, secret, events) VALUES(?, ?, ?)', url.href, sealSecret(secret), JSON.stringify(b.events ?? ['*'])), secret };
  });
  app.delete('/api/webhooks/:id', { preHandler: admins }, (req) => {
    run('DELETE FROM webhooks WHERE id = ?', Number((req.params as any).id));
    return { ok: true };
  });

  app.get('/api/audit', { preHandler: admins }, () =>
    all('SELECT a.*, u.name user_name, k.name api_key_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id LEFT JOIN api_keys k ON k.id = a.api_key_id ORDER BY a.id DESC LIMIT 200'));

  // --- Media ---
  // base64 adds a third, so the biggest allowed file (a 25 MB document) needs a bigger body than the rest of the API.
  app.post('/api/media', { preHandler: anyone, bodyLimit: 36 * 1024 * 1024 }, (req) => {
    const { name, mime, data } = req.body as any;
    const ext = uploadExt(mime);
    if (!ext) fail(415, 'Attach an image, PDF, voice note, audio or MP4 video file');
    const buf = Buffer.from(String(data), 'base64');
    const limit = ext === 'pdf' ? MAX_UPLOAD.document : ['png', 'jpg', 'webp'].includes(ext) ? MAX_UPLOAD.image : MAX_UPLOAD.audioVideo;
    if (buf.length > limit) fail(413, `Files of this kind can be up to ${limit / 1024 / 1024} MB`);
    // The declared type is only a claim. The bytes decide.
    const found = detectMedia(buf);
    if (!found || !sameKind(found.ext, ext)) fail(415, "That file doesn't match its type");
    const file = saveMedia(buf, ext, { mime: canonicalMime(ext), name: String(name || ''), userId: req.user.id });
    return { mediaFile: file, mime: canonicalMime(ext), fileName: basename(String(name || file)) };
  });

  app.get('/api/media/:file', { preHandler: anyone }, (req, reply) => {
    const file = basename((req.params as any).file);
    const path = join(config.mediaDir, file);
    if (!existsSync(path) || !canFetchFile(req.user, file)) fail(404, 'File not found');
    const ext = file.split('.').pop() ?? '';
    const size = statSync(path).size;
    reply.header('content-type', mimeOfExt(ext)).header('accept-ranges', 'bytes');
    if (!isInline(ext)) reply.header('content-disposition', `attachment; filename="${file}"`);
    const header = req.headers.range;
    if (header) {
      const range = parseRange(header, size);
      if (!range) return reply.status(416).header('content-range', `bytes */${size}`).send();
      return reply.status(206).header('content-range', `bytes ${range.start}-${range.end}/${size}`).header('content-length', range.end - range.start + 1)
        .send(createReadStream(path, { start: range.start, end: range.end }));
    }
    return reply.header('content-length', size).send(createReadStream(path));
  });

  // --- Simulator: play the customer ---
  // The "break it" menu: the next send on this simulator channel fails like Meta would fail it.
  app.post('/api/simulator/break', { preHandler: simulatorGuard }, (req) => {
    const b = req.body as any;
    if (getChannel(Number(b.channelId))?.type !== 'simulator') fail(400, 'Pick a simulator channel');
    const code = Number(b.code);
    if (!Number.isInteger(code) || code <= 0) fail(400, 'Pick an error code');
    breakSimulator(Number(b.channelId), code);
    return { ok: true };
  });

  app.post('/api/simulator/inbound', { preHandler: simulatorGuard }, async (req) => {
    const { channelId, from, name, body, form, bsuid, username, voice, location, reactionTo, emoji } = req.body as any;
    const channel = getChannel(Number(channelId));
    if (channel?.type !== 'simulator') fail(400, 'Pick a simulator channel');
    // "Hide my number": the customer is known by a username and BSUID only, as on real WhatsApp.
    const hidden = !!bsuid;
    if ((!hidden && !normalizePhone(String(from ?? ''))) || !(String(body ?? '').trim() || form || voice || location || reactionTo)) fail(400, 'A phone number and a message are required');
    const who = { channelId: channel!.id, from: hidden ? '' : String(from), bsuid: hidden ? String(bsuid) : undefined, username: hidden ? String(username ?? '') : undefined, name: String(name ?? '') };
    if (reactionTo) {
      // Simulator messages have no WhatsApp id, so give the target one before reacting to it.
      const t = get<{ id: number; external_id: string | null }>('SELECT m.id, m.external_id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ? AND c.channel_id = ?', Number(reactionTo), channel!.id) ?? fail(404, 'Message not found');
      const ext = t.external_id ?? `sim_msg_${t.id}`;
      if (!t.external_id) run('UPDATE messages SET external_id = ? WHERE id = ?', ext, t.id);
      receiveReaction(channel!.id, ext, String(emoji ?? ''));
      return { ok: true };
    }
    if (voice) {
      const file = saveMedia(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(32)]), 'ogg', { mime: 'audio/ogg', name: 'voice.ogg' });
      return receiveInbound({ ...who, body: '', kind: 'media', payload: { mediaFile: file, mime: 'audio/ogg', fileName: 'voice.ogg', mediaType: 'audio', voice: true } });
    }
    if (location) {
      const l = { lat: Number(location.lat), lng: Number(location.lng), name: String(location.name ?? ''), address: String(location.address ?? '') };
      return receiveInbound({ ...who, body: `📍 ${l.name || l.address || 'Location'}`, kind: 'location', payload: l });
    }
    return receiveInbound({ ...who, body: String(body ?? ''), form });
  });

  app.get('/api/simulator/thread', { preHandler: simulatorGuard }, (req) => {
    const { channelId, from, bsuid } = req.query as any;
    // Simulator only: this bypasses inbox permissions, so it must never read a real channel.
    if (getChannel(Number(channelId))?.type !== 'simulator') fail(400, 'Pick a simulator channel');
    if (bsuid) {
      return all(
        `SELECT m.id, m.direction, m.kind, m.body, m.payload, m.status, m.created_at FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE c.channel_id = ? AND c.contact_id IN (SELECT contact_id FROM contact_identities WHERE bsuid = ?) AND m.direction != 'internal' ORDER BY m.id DESC LIMIT 100`,
        Number(channelId), String(bsuid),
      ).reverse().map((m: any) => ({ ...m, payload: parse(m.payload, {}) }));
    }
    return all(
      `SELECT m.id, m.direction, m.kind, m.body, m.payload, m.status, m.created_at FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN contacts k ON k.id = c.contact_id
       WHERE c.channel_id = ? AND k.phone = ? AND m.direction != 'internal' ORDER BY m.id DESC LIMIT 100`,
      Number(channelId), normalizePhone(String(from)),
    ).reverse().map((m: any) => ({ ...m, payload: parse(m.payload, {}) }));
  });

  // --- Meta webhook ---
  app.get('/webhooks/whatsapp', (req, reply) => {
    const q = req.query as Record<string, string>;
    const tokens = all<Channel>("SELECT * FROM channels WHERE type = 'whatsapp_cloud'").map((c) => channelConfig<WhatsAppConfig>(c).verifyToken);
    if (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] && tokens.includes(q['hub.verify_token'])) {
      // Meta reaching us at all proves the address and token are right, which is what the setup wizard waits for.
      for (const c of all<Channel>("SELECT * FROM channels WHERE type = 'whatsapp_cloud'")) {
        if (channelConfig<WhatsAppConfig>(c).verifyToken === q['hub.verify_token']) run('UPDATE channels SET last_webhook_at = ? WHERE id = ?', Date.now(), c.id);
      }
      return reply.type('text/plain').send(q['hub.challenge']);
    }
    return reply.status(403).send({ error: 'Verification failed' });
  });
}
