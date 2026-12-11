import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { adapterFor, getChannel, type Outbound } from './channels/index.ts';
import { config } from './config.ts';
import { audit, get, getSettings, insert, parse, run, all, tx } from './db.ts';
import { emitWebhook, publish } from './events.ts';
import { detectMood } from './ai.ts';
import { awardReply } from './gamification.ts';
import { ALERT_CODES, plainError } from './meta-errors.ts';
import { buildTemplateComponents, cacheMediaId, cachedMediaId, mediaHeaderFormat, missingMessage } from './templates.ts';

export const SESSION_WINDOW_MS = 24 * 3600e3;
/** How long bots and the AI stay quiet after a person writes in a chat. */
export const HUMAN_HOLD_MS = 12 * 3600e3;
export const STATUS_RANK: Record<string, number> = { queued: 0, sent: 1, delivered: 2, read: 3, acted: 4 };

export class SendBlocked extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** A contact whose number Meta hides is stored as '@<BSUID>' in the phone column. */
export const hasPhone = (p: string) => p.startsWith('+');

export const normalizePhone = (raw: string) => {
  if (String(raw).trim().startsWith('@')) return ''; // a placeholder, never a number
  const digits = String(raw).replace(/\D/g, '');
  return digits ? `+${digits}` : '';
};

export const windowOpen = (c: { last_inbound_at: number | null }, now = Date.now()) =>
  !!c.last_inbound_at && now - c.last_inbound_at < SESSION_WINDOW_MS;

/** A customer who opted in and hasn't since said STOP. Only the customer can change the second part. */
export const hasConsent = (k: { opted_in: number; opted_out_at: number | null }) => !!k.opted_in && !k.opted_out_at;

/**
 * Why a template may not go to this contact, or null when it may. Marketing always needs
 * consent. Any template that opens a conversation (the window is closed) needs it too,
 * so only replies inside an open window can skip it, and only for utility or login codes.
 */
export function templateConsentProblem(
  contact: { opted_in: number; opted_out_at: number | null; last_inbound_at: number | null }, category: string, now = Date.now(),
): string | null {
  if (hasConsent(contact)) return null;
  if (String(category).toUpperCase() === 'MARKETING') {
    return contact.opted_out_at ? 'This customer replied STOP, so marketing messages are off.' : "This customer hasn't opted in to marketing messages.";
  }
  if (!windowOpen(contact, now)) {
    return contact.opted_out_at ? 'This customer replied STOP. Wait for them to message you first.' : "This customer hasn't opted in, so you can't message them first.";
  }
  return null;
}

export function upsertContact(phone: string, name = ''): number {
  const p = normalizePhone(phone);
  if (!p) throw new Error('A valid phone number is required');
  const found = get<{ id: number; name: string }>('SELECT id, name FROM contacts WHERE phone = ?', p);
  if (found) {
    if (name && !found.name) run('UPDATE contacts SET name = ? WHERE id = ?', name, found.id);
    return found.id;
  }
  return insert('INSERT INTO contacts(name, phone, created_at) VALUES(?, ?, ?)', name, p, Date.now());
}

interface Identity { phone?: string; bsuid?: string; username?: string; name?: string; previousBsuid?: string; moveNumber?: boolean }

const contactByBsuid = (b?: string) => (b ? get<{ contact_id: number }>('SELECT contact_id FROM contact_identities WHERE bsuid = ?', b)?.contact_id : undefined);

/**
 * Finds or creates the person behind an inbound message or call. A customer may arrive with a
 * number, a BSUID or both, and the same person may show up in all three ways over time.
 */
export function resolveContact(i: Identity): number {
  const phone = i.phone ? normalizePhone(i.phone) : '';
  const bsuid = i.bsuid || undefined;
  if (!phone && !bsuid) throw new Error('A phone number or WhatsApp user id is required');
  const byB = contactByBsuid(bsuid) ?? contactByBsuid(i.previousBsuid);
  const byP = phone ? get<{ id: number }>('SELECT id FROM contacts WHERE phone = ?', phone)?.id : undefined;
  let id: number;
  if (byB && byP && byB !== byP) {
    mergeContacts(byP, byB);
    id = byP;
  } else if (byP) {
    id = byP;
  } else if (byB) {
    id = byB;
    const cur = get<{ phone: string }>('SELECT phone FROM contacts WHERE id = ?', id)!;
    if (phone && (!hasPhone(cur.phone) || i.moveNumber)) run('UPDATE contacts SET phone = ? WHERE id = ?', phone, id);
  } else {
    id = insert('INSERT INTO contacts(name, phone, username, created_at) VALUES(?, ?, ?, ?)', i.name ?? '', phone || `@${bsuid}`, i.username ?? '', Date.now());
  }
  if (bsuid) run('INSERT OR IGNORE INTO contact_identities(bsuid, contact_id) VALUES(?, ?)', bsuid, id);
  if (i.name) run("UPDATE contacts SET name = ? WHERE id = ? AND name = ''", i.name, id);
  if (i.username) run('UPDATE contacts SET username = ? WHERE id = ?', i.username, id);
  return id;
}

/** Folds `drop` into `keep` without losing a message, a tag, or an opt-out. */
export function mergeContacts(keep: number, drop: number) {
  if (keep === drop) return;
  tx(() => {
    const k = get<any>('SELECT * FROM contacts WHERE id = ?', keep)!;
    const d = get<any>('SELECT * FROM contacts WHERE id = ?', drop)!;
    for (const dc of all<any>('SELECT * FROM conversations WHERE contact_id = ?', drop)) {
      const kc = get<any>('SELECT * FROM conversations WHERE contact_id = ? AND channel_id = ?', keep, dc.channel_id);
      if (!kc) { run('UPDATE conversations SET contact_id = ? WHERE id = ?', keep, dc.id); continue; }
      for (const t of ['messages', 'reminders', 'bot_runs', 'calls', 'conversions']) run(`UPDATE ${t} SET conversation_id = ? WHERE conversation_id = ?`, kc.id, dc.id);
      const later = (a: number | null, b: number | null) => (a == null ? b : b == null ? a : Math.max(a, b));
      const newer = (dc.last_message_at ?? 0) > (kc.last_message_at ?? 0) ? dc : kc;
      run(
        `UPDATE conversations SET unread = ?, last_inbound_at = ?, last_outbound_at = ?, last_message_at = ?, last_preview = ?, assignee_id = ?,
           first_inbound_at = ?, first_response_at = ? WHERE id = ?`,
        kc.unread + dc.unread, later(kc.last_inbound_at, dc.last_inbound_at), later(kc.last_outbound_at, dc.last_outbound_at),
        later(kc.last_message_at, dc.last_message_at), newer.last_preview, kc.assignee_id ?? dc.assignee_id,
        kc.first_inbound_at ?? dc.first_inbound_at, kc.first_response_at ?? dc.first_response_at, kc.id,
      );
      run('DELETE FROM conversations WHERE id = ?', dc.id);
    }
    for (const t of ['conversions', 'broadcast_recipients', 'call_list_items', 'carts', 'contact_identities']) {
      run(`UPDATE OR IGNORE ${t} SET contact_id = ? WHERE contact_id = ?`, keep, drop);
    }
    const tags = [...new Set([...parse<string[]>(k.tags, []), ...parse<string[]>(d.tags, [])])];
    const fields = { ...parse(d.fields, {}), ...parse(k.fields, {}) };
    // An opt-out on either side wins. Only the customer can undo it.
    const outAt = k.opted_out_at || d.opted_out_at ? Math.max(k.opted_out_at ?? 0, d.opted_out_at ?? 0) : null;
    run(
      `UPDATE contacts SET tags = ?, fields = ?, name = ?, email = ?, username = ?, opted_out_at = ?, opted_in = ? WHERE id = ?`,
      JSON.stringify(tags), JSON.stringify(fields), k.name || d.name, k.email || d.email, k.username || d.username,
      outAt, outAt ? 0 : k.opted_in || d.opted_in ? 1 : 0, keep,
    );
    run('DELETE FROM contacts WHERE id = ?', drop);
    audit(null, 'contacts.merge', `contact:${drop} -> contact:${keep}`);
  });
}

export function ensureConversation(contactId: number, channelId: number): number {
  const c = get<{ id: number }>('SELECT id FROM conversations WHERE contact_id = ? AND channel_id = ?', contactId, channelId);
  return c?.id ?? insert('INSERT INTO conversations(contact_id, channel_id, created_at) VALUES(?, ?, ?)', contactId, channelId, Date.now());
}

/** The one-line summary shown in the chat list. Files without a caption get a label for what they are. */
export function preview(kind: string, body: string, payload: any = {}) {
  // A form's answers can hold fields that are hidden from agents, so the list only says one arrived.
  if (payload?.answers) return '📋 Form submitted';
  if (body) return body.slice(0, 120);
  if (kind !== 'media') return '';
  const mime = String(payload?.mime ?? '');
  const type = payload?.mediaType ?? (mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : mime.startsWith('image/') ? 'image' : 'document');
  if (type === 'audio') return payload?.voice ? '🎤 Voice message' : '🎵 Audio';
  if (type === 'video') return '🎬 Video';
  if (type === 'sticker') return 'Sticker';
  if (type === 'document') return `📎 ${payload?.fileName ?? 'Document'}`.slice(0, 120);
  return 'Attachment';
}

const quote = (m: { body: string; kind: string; payload: string }) => preview(m.kind, m.body, parse(m.payload, {})).slice(0, 80);

/** A customer's reaction decorates a message. It is not a message, so nothing else about the chat changes. */
export function receiveReaction(channelId: number, targetExternalId: string, emoji: string): boolean {
  const t = get<{ id: number; conversation_id: number; payload: string }>(
    'SELECT m.id, m.conversation_id, m.payload FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.external_id = ? AND c.channel_id = ?', targetExternalId, channelId,
  );
  if (!t) return false;
  setReaction(t.id, t.payload, 'customer', emoji);
  // A reaction is a customer action, so it keeps the 24-hour window open.
  run('UPDATE conversations SET last_inbound_at = ? WHERE id = ?', Date.now(), t.conversation_id);
  publish({ type: 'message', conversationId: t.conversation_id, id: t.id });
  publish({ type: 'conversation', id: t.conversation_id });
  return true;
}

function setReaction(messageId: number, payloadJson: string, who: 'customer' | 'agent', emoji: string) {
  const p = parse<Record<string, any>>(payloadJson, {});
  const reactions = { ...(p.reactions ?? {}) };
  if (emoji) reactions[who] = emoji; else delete reactions[who];
  if (Object.keys(reactions).length) p.reactions = reactions; else delete p.reactions;
  run('UPDATE messages SET payload = ? WHERE id = ?', JSON.stringify(p), messageId);
}

export function addSystemNote(conversationId: number, body: string) {
  const id = insert(
    "INSERT INTO messages(conversation_id, direction, kind, body, status, via, created_at) VALUES(?, 'internal', 'system', ?, 'sent', 'system', ?)",
    conversationId, body, Date.now(),
  );
  publish({ type: 'message', conversationId, id });
  return id;
}

export function addNote(conversationId: number, userId: number, body: string) {
  const id = insert(
    "INSERT INTO messages(conversation_id, direction, kind, body, status, user_id, via, created_at) VALUES(?, 'internal', 'note', ?, 'sent', ?, 'agent', ?)",
    conversationId, body, userId, Date.now(),
  );
  publish({ type: 'message', conversationId, id });
  return id;
}

/** Least-recently-assigned active agent. Round robin that survives restarts. */
export function pickAgent(): number | null {
  const u = get<{ id: number }>("SELECT id FROM users WHERE active = 1 AND role != 'admin' ORDER BY last_assigned_at, id LIMIT 1")
    ?? get<{ id: number }>('SELECT id FROM users WHERE active = 1 ORDER BY last_assigned_at, id LIMIT 1');
  return u?.id ?? null;
}

/** A human stepping in ends any bot flow, so the two never answer over each other. */
function stopBots(conversationId: number) {
  run("UPDATE bot_runs SET status = 'handoff', ended_at = ?, wake_at = NULL WHERE conversation_id = ? AND status IN ('waiting', 'sleeping', 'running')", Date.now(), conversationId);
}

export function assign(conversationId: number, userId: number | null, actor: Parameters<typeof audit>[0] = null) {
  run('UPDATE conversations SET assignee_id = ? WHERE id = ?', userId, conversationId);
  if (userId) {
    run('UPDATE users SET last_assigned_at = ? WHERE id = ?', Date.now(), userId);
    stopBots(conversationId);
  }
  const name = userId ? get<{ name: string }>('SELECT name FROM users WHERE id = ?', userId)?.name : null;
  addSystemNote(conversationId, name ? `Assigned to ${name}` : 'Unassigned');
  audit(actor, 'conversation.assign', `conversation:${conversationId} -> ${userId}`);
  publish({ type: 'conversation', id: conversationId });
}

/** The SLA clock restarts when a bot passes a customer to a person. */
export function restartSla(conversationId: number) {
  run(
    'UPDATE conversations SET first_response_at = NULL, first_inbound_at = ?, sla_due_at = ? WHERE id = ?',
    Date.now(), Date.now() + getSettings().sla_minutes * 60e3, conversationId,
  );
}

export function isWithinWorkingHours(now = new Date()): boolean {
  const h = getSettings().working_hours;
  if (!h.enabled) return true;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: h.timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(now);
  const part = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(part('weekday'));
  const time = `${part('hour').replace('24', '00')}:${part('minute')}`;
  return h.days.includes(day) && time >= h.start && time < h.end;
}

const OPT_OUT = /^\s*(stop|unsubscribe|opt[ -]?out)\s*[.!]*\s*$/i;
const OPT_IN = /^\s*(start|subscribe|opt[ -]?in)\s*[.!]*\s*$/i;

export interface Inbound {
  channelId: number; from: string; bsuid?: string; username?: string; name?: string; body: string; kind?: 'text' | 'media' | 'location' | 'contacts';
  payload?: unknown; replyTo?: string; externalId?: string; referral?: { source: string; headline: string; clickId?: string };
  form?: Record<string, unknown>;
}

/** Keeps form answers to plain short values, because they come straight from outside. */
function cleanAnswers(form: Record<string, unknown>) {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(form).slice(0, 50)) {
    if (/^[\w -]{1,60}$/.test(k) && ['string', 'number', 'boolean'].includes(typeof v)) out[k] = String(v).slice(0, 500);
  }
  return out;
}

/** Hooks registered at startup. Bots and AI sit on top of messaging, not inside it. */
type InboundHook = (conversationId: number, text: string, isNew: boolean) => Promise<void>;
let inboundHook: InboundHook = async () => {};
export const setInboundHook = (fn: InboundHook) => { inboundHook = fn; };

export async function receiveInbound(m: Inbound): Promise<{ conversationId: number; messageId: number } | null> {
  if (m.externalId && get('SELECT 1 FROM messages WHERE external_id = ?', m.externalId)) return null; // Meta retries webhooks
  const now = Date.now();
  const contactId = resolveContact({ phone: m.from, bsuid: m.bsuid, username: m.username, name: m.name });
  const conversationId = ensureConversation(contactId, m.channelId);
  const before = get<any>('SELECT * FROM conversations WHERE id = ?', conversationId);
  const isNew = !before.last_inbound_at || before.status === 'resolved';
  const kind = m.kind ?? 'text';
  const answers = m.form ? cleanAnswers(m.form) : undefined;
  if (m.replyTo) {
    const q = get<{ id: number; body: string; kind: string; payload: string }>(
      'SELECT id, body, kind, payload FROM messages WHERE external_id = ? AND conversation_id = ?', m.replyTo, conversationId,
    );
    if (q) m.payload = { ...(m.payload as object), replyTo: { id: q.id, preview: quote(q) } };
  }
  if (answers) {
    m.body = `📋 Form submitted\n${Object.entries(answers).map(([k, v]) => `${k.replaceAll('_', ' ')}: ${v}`).join('\n')}`;
    m.payload = { ...(m.payload as object), answers };
  }
  // The unique index is the real guard against a retried webhook: nothing below runs twice.
  const inserted = run(
    `INSERT INTO messages(conversation_id, direction, kind, body, payload, status, external_id, via, created_at) VALUES(?, 'in', ?, ?, ?, 'read', ?, 'customer', ?)
     ON CONFLICT(external_id) WHERE external_id IS NOT NULL DO NOTHING`,
    conversationId, kind, m.body, JSON.stringify(m.payload ?? {}), m.externalId ?? null, now,
  );
  if (!inserted.changes) return null;
  const messageId = Number(inserted.lastInsertRowid);
  if (answers) {
    const c = get<{ fields: string }>('SELECT fields FROM contacts WHERE id = ?', contactId)!;
    run('UPDATE contacts SET fields = ? WHERE id = ?', JSON.stringify({ ...parse(c.fields, {}), ...answers }), contactId);
  }

  // The third tick: a reply means every outbound message before it got a real reaction.
  const acted = all<{ id: number }>(
    "SELECT id FROM messages WHERE conversation_id = ? AND direction = 'out' AND status IN ('sent', 'delivered', 'read')", conversationId,
  );
  run("UPDATE messages SET status = 'acted' WHERE conversation_id = ? AND direction = 'out' AND status IN ('sent', 'delivered', 'read')", conversationId);
  for (const a of acted) publish({ type: 'message', conversationId, id: a.id });

  const s = getSettings();
  run(
    `UPDATE conversations SET status = 'open', snooze_until = NULL, unread = unread + 1, last_inbound_at = ?, last_message_at = ?, last_preview = ?, mood = ?,
       first_inbound_at = CASE WHEN ? THEN ? ELSE first_inbound_at END,
       first_response_at = CASE WHEN ? THEN NULL ELSE first_response_at END,
       sla_due_at = CASE WHEN ? THEN ? ELSE sla_due_at END,
       sla_breached = CASE WHEN ? THEN 0 ELSE sla_breached END,
       resolved_at = NULL WHERE id = ?`,
    now, now, preview(kind, m.body, m.payload), detectMood(m.body),
    isNew ? 1 : 0, now, isNew ? 1 : 0, isNew ? 1 : 0, now + s.sla_minutes * 60e3, isNew ? 1 : 0, conversationId,
  );
  if (m.referral) {
    const c = get<{ fields: string }>('SELECT fields FROM contacts WHERE id = ?', contactId)!;
    run('UPDATE contacts SET fields = ? WHERE id = ?', JSON.stringify({ ...parse(c.fields, {}), ad_source: m.referral.source, ad_headline: m.referral.headline, ...(m.referral.clickId ? { ctwa_clid: m.referral.clickId } : {}) }), contactId);
  }

  publish({ type: 'message', conversationId, id: messageId });
  publish({ type: 'conversation', id: conversationId });
  emitWebhook('message.received', { conversationId, messageId, from: normalizePhone(m.from) || (m.bsuid ? `@${m.bsuid}` : ''), body: m.body });

  if (OPT_OUT.test(m.body)) {
    run('UPDATE contacts SET opted_out_at = ?, opted_in = 0 WHERE id = ?', now, contactId);
    addSystemNote(conversationId, 'Contact opted out of broadcasts');
    await send(conversationId, { kind: 'text', body: "You're unsubscribed. Reply START any time to opt back in." }, { via: 'system' });
    return { conversationId, messageId };
  }
  if (OPT_IN.test(m.body)) {
    run('UPDATE contacts SET opted_out_at = NULL, opted_in = 1 WHERE id = ?', contactId);
    addSystemNote(conversationId, 'Contact opted in to broadcasts');
    await send(conversationId, { kind: 'text', body: "You're subscribed. Thanks for coming back!" }, { via: 'system' });
    return { conversationId, messageId };
  }

  // A location or shared contact has no words for a bot or the AI to read.
  await inboundHook(conversationId, kind === 'location' || kind === 'contacts' ? '' : m.body, isNew);
  return { conversationId, messageId };
}

export type Draft =
  | { kind: 'text'; body: string }
  | { kind: 'media'; body: string; mediaFile: string; mime: string; fileName: string }
  | { kind: 'buttons'; body: string; options: string[] }
  | { kind: 'template'; templateId: number }
  | { kind: 'form'; formId: number }
  | { kind: 'call_permission'; body: string };

interface SendOpts { userId?: number; via?: 'agent' | 'bot' | 'ai' | 'broadcast' | 'system' | 'api'; /** id of a message in this chat to quote */ replyTo?: number }

/**
 * A short, stable label for why a send failed: Meta's error code, `network` when we never got an answer,
 * `http_<status>` otherwise. A wait Meta asked for is appended as `;retry=<seconds>`.
 */
function errorCode(e: unknown): string | null {
  const x = e as { code?: unknown; status?: number; network?: boolean; retryAfter?: number };
  const base = x.network ? 'network' : x.status && x.status >= 500 ? `http_${x.status}` : x.code != null ? String(x.code) : x.status ? `http_${x.status}` : null;
  return base && x.retryAfter ? `${base};retry=${x.retryAfter}` : base;
}

/** Every outbound message goes through here, so the policy rules can't be bypassed. */
export async function send(conversationId: number, draft: Draft, opts: SendOpts = {}): Promise<number> {
  const c = get<any>(
    'SELECT c.*, k.phone, k.name, k.email, k.fields, k.opted_in, k.opted_out_at FROM conversations c JOIN contacts k ON k.id = c.contact_id WHERE c.id = ?', conversationId,
  );
  if (!c) throw new SendBlocked('not_found', 'Conversation not found');
  const channel = getChannel(c.channel_id);
  if (!channel?.enabled) throw new SendBlocked('channel_disabled', 'This channel is disabled');
  const via = opts.via ?? 'agent';

  if (draft.kind !== 'template' && !windowOpen(c)) {
    throw new SendBlocked('window_closed', 'The 24-hour window is closed. Send an approved template instead.');
  }
  if (via === 'agent' && (draft.kind === 'text' || draft.kind === 'media') && opts.userId && getSettings().block_agent_contact_sharing) {
    const me = get<{ email: string; phone: string | null }>('SELECT email, phone FROM users WHERE id = ?', opts.userId)!;
    const text = draft.body.toLowerCase();
    const digits = draft.body.replace(/\D/g, '');
    const myDigits = (me.phone ?? '').replace(/\D/g, '');
    if (text.includes(me.email.toLowerCase()) || (myDigits.length >= 7 && digits.includes(myDigits))) {
      throw new SendBlocked('contact_sharing_blocked', "Agents can't share their personal phone or email with customers.");
    }
  }

  let outbound: Outbound;
  let body: string;
  let kind: string = draft.kind;
  let payload: Record<string, unknown> = {};
  const to = c.phone as string;
  if (draft.kind === 'template') {
    const t = get<any>('SELECT * FROM templates WHERE id = ?', draft.templateId);
    if (!t) throw new SendBlocked('not_found', 'Template not found');
    if (t.status !== 'APPROVED') throw new SendBlocked('template_not_approved', 'Only approved templates can be sent');
    if (!hasPhone(to) && String(t.category).toUpperCase() === 'AUTHENTICATION') throw new SendBlocked('phone_required', 'Login code templates need a phone number, and this customer has only a WhatsApp username.');
    const problem = templateConsentProblem(c, t.category);
    if (problem) throw new SendBlocked('consent_required', problem);
    let built = buildTemplateComponents(t, c);
    const problem2 = missingMessage(built);
    if (problem2) throw new SendBlocked('template_value_missing', problem2);
    if (t.header_media && mediaHeaderFormat(t)) {
      const file = get<{ mime: string; name: string }>('SELECT mime, name FROM media WHERE file = ?', t.header_media);
      if (!file) throw new SendBlocked('template_value_missing', 'The header file for this template is gone. Pick it again.');
      let headerMediaId = cachedMediaId(t.header_media, channel.id);
      if (!headerMediaId) {
        // Uploaded here, before the message exists, so a failed upload leaves no half-sent bubble.
        headerMediaId = await adapterFor(channel.type).uploadHeader?.(channel, { path: join(config.mediaDir, t.header_media), mime: file.mime, name: file.name ?? t.header_media })
          .catch((e) => { throw new SendBlocked('media_upload_failed', `Could not upload the template's header file: ${(e as Error).message}`); });
        if (headerMediaId) cacheMediaId(t.header_media, channel.id, headerMediaId);
      }
      built = buildTemplateComponents(t, c, { headerMediaId });
    }
    body = built.text;
    payload = { template: t.name, header: built.header, footer: t.footer, buttons: parse(t.buttons, []) };
    outbound = { kind: 'template', to, name: t.name, language: t.language, components: built.components };
  } else if (draft.kind === 'form') {
    const f = get<any>('SELECT * FROM forms WHERE id = ?', draft.formId);
    if (!f) throw new SendBlocked('not_found', 'Form not found');
    if (channel.type === 'whatsapp_cloud' && !f.meta_flow_id) throw new SendBlocked('form_not_linked', 'Add the Meta Flow ID to this form before sending it on WhatsApp.');
    body = f.body;
    const token = randomUUID();
    payload = { form: { id: f.id, name: f.name, cta: f.cta, fields: parse(f.fields, []), token } };
    outbound = { kind: 'flow', to, body, cta: f.cta, flowId: f.meta_flow_id, screen: f.screen, token };
  } else if (draft.kind === 'call_permission') {
    body = draft.body;
    payload = { options: ['Allow calls'] };
    outbound = { kind: 'call_permission', to, body };
  } else if (draft.kind === 'buttons') {
    body = draft.body;
    payload = { options: draft.options };
    outbound = { kind: 'buttons', to, body, options: draft.options };
  } else if (draft.kind === 'media') {
    body = draft.body;
    payload = { mediaFile: draft.mediaFile, mime: draft.mime, fileName: draft.fileName };
    outbound = { kind: 'media', to, body, filePath: join(config.mediaDir, draft.mediaFile), mime: draft.mime, fileName: draft.fileName };
  } else {
    body = draft.body;
    outbound = { kind: 'text', to, body };
  }

  if (opts.replyTo) {
    const q = get<{ body: string; kind: string; payload: string; external_id: string | null }>(
      'SELECT body, kind, payload, external_id FROM messages WHERE id = ? AND conversation_id = ?', opts.replyTo, conversationId,
    );
    if (!q) throw new SendBlocked('bad_reply', 'That message is not in this chat');
    payload = { ...payload, replyTo: { id: opts.replyTo, preview: quote(q) } };
    if (q.external_id) outbound.replyTo = q.external_id;
  }

  const now = Date.now();
  const id = insert(
    "INSERT INTO messages(conversation_id, direction, kind, body, payload, status, user_id, via, created_at) VALUES(?, 'out', ?, ?, ?, 'queued', ?, ?, ?)",
    conversationId, kind, body, JSON.stringify(payload), opts.userId ?? null, via, now,
  );
  publish({ type: 'message', conversationId, id });
  try {
    const { externalId } = await adapterFor(channel.type).send(channel, outbound);
    run("UPDATE messages SET status = 'sent', external_id = ? WHERE id = ?", externalId, id);
    if (channel.alert) run('UPDATE channels SET alert = NULL WHERE id = ?', channel.id);
  } catch (e) {
    const code = (e as { code?: unknown; network?: boolean }).network ? 'network' : (e as { code?: unknown }).code;
    const words = plainError(code, (e as Error).message);
    run("UPDATE messages SET status = 'failed', error = ?, error_code = ? WHERE id = ?", words, errorCode(e), id);
    // A problem with the whole number, not this one message: tell the admins until a send gets through again.
    if (code != null && ALERT_CODES.has(String(code))) run('UPDATE channels SET alert = ? WHERE id = ?', words, channel.id);
    publish({ type: 'message', conversationId, id });
    return id;
  }

  // Bots and AI count as a first response: a chat they fully handled hasn't breached anything.
  const firstReply = ['agent', 'bot', 'ai', 'api'].includes(via) && !c.first_response_at && c.first_inbound_at;
  if (via === 'agent') stopBots(conversationId);
  // A person wrote (an agent, or a script using their API key): hold the bots for a while. Messages with no person behind them, such as order updates, don't count.
  if (opts.userId) run('UPDATE conversations SET human_until = ? WHERE id = ?', now + HUMAN_HOLD_MS, conversationId);
  run(
    `UPDATE conversations SET last_outbound_at = ?, last_message_at = ?, last_preview = ?, unread = CASE WHEN ? THEN 0 ELSE unread END,
       first_response_at = CASE WHEN ? THEN ? ELSE first_response_at END, sla_due_at = CASE WHEN ? THEN NULL ELSE sla_due_at END WHERE id = ?`,
    now, now, preview(kind, body, payload), via === 'agent' ? 1 : 0, firstReply ? 1 : 0, now, firstReply ? 1 : 0, conversationId,
  );
  if (via === 'agent' && opts.userId) {
    awardReply(opts.userId, firstReply ? now - c.first_inbound_at : null);
    if (!c.assignee_id) assign(conversationId, opts.userId, { id: opts.userId }); // replying to an unassigned chat takes it
  }
  publish({ type: 'message', conversationId, id });
  publish({ type: 'conversation', id: conversationId });
  emitWebhook('message.sent', { conversationId, messageId: id, to, body, via });
  return id;
}

/**
 * An agent reacts to a message. It follows the same rules as send(): the channel must be on and the
 * 24-hour window open. It adds an emoji to the message and creates no message of its own.
 */
export async function sendReaction(messageId: number, emoji: string): Promise<void> {
  const t = get<any>(
    `SELECT m.id, m.external_id, m.payload, m.conversation_id, c.channel_id, c.last_inbound_at, k.phone
     FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN contacts k ON k.id = c.contact_id WHERE m.id = ? AND m.direction IN ('in', 'out')`, messageId,
  );
  if (!t) throw new SendBlocked('not_found', 'Message not found');
  const channel = getChannel(t.channel_id);
  if (!channel?.enabled) throw new SendBlocked('channel_disabled', 'This channel is disabled');
  if (!windowOpen(t)) throw new SendBlocked('window_closed', 'The 24-hour window is closed, so you can only send a template.');
  if (channel.type !== 'simulator' && !t.external_id) throw new SendBlocked('not_reactable', 'WhatsApp does not know this message yet.');
  if (channel.type === 'whatsapp_cloud') await adapterFor(channel.type).send(channel, { kind: 'reaction', to: t.phone, targetExternalId: t.external_id, emoji });
  setReaction(t.id, t.payload, 'agent', emoji);
  publish({ type: 'message', conversationId: t.conversation_id, id: t.id });
}

/** Opening a chat marks the customer's latest message as read on their phone. A failure here never matters. */
export function markInboundRead(conversationId: number) {
  const m = get<{ external_id: string; channel_id: number }>(
    "SELECT m.external_id, c.channel_id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.conversation_id = ? AND m.direction = 'in' AND m.external_id IS NOT NULL ORDER BY m.id DESC LIMIT 1", conversationId,
  );
  const channel = m && getChannel(m.channel_id);
  if (m && channel?.enabled) void adapterFor(channel.type).markRead?.(channel, m.external_id).catch(() => {});
}

/** Applies a delivery receipt. Receipts can arrive out of order, so status only ever moves forward. */
/** Returns false when the message isn't known yet, so the caller can try again. */
export function applyStatus(externalId: string, status: string, error?: string): boolean {
  const m = get<{ id: number; conversation_id: number; status: string }>('SELECT id, conversation_id, status FROM messages WHERE external_id = ?', externalId);
  if (!m) return false;
  if (status === 'failed') {
    run("UPDATE messages SET status = 'failed', error = ? WHERE id = ?", error ?? 'Delivery failed', m.id);
  } else {
    if ((STATUS_RANK[status] ?? -1) <= (STATUS_RANK[m.status] ?? 99)) return true;
    run('UPDATE messages SET status = ? WHERE id = ?', status, m.id);
  }
  publish({ type: 'message', conversationId: m.conversation_id, id: m.id });
  emitWebhook('message.status', { messageId: m.id, status });
  return true;
}
