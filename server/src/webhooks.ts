import type { FastifyInstance } from 'fastify';
import { channelConfig, type Channel } from './channels/index.ts';
import { downloadMedia, MediaTooLarge, parseWebhook, verifySignature, type ParsedInbound, type WhatsAppConfig } from './channels/whatsapp.ts';
import { onCallEvent, onCallStatus } from './calls.ts';
import { all, get, insert, run, tx } from './db.ts';
import { baseMime, inboundExt, saveMedia } from './media.ts';
import { applyStatus, receiveInbound, receiveReaction, resolveContact } from './messaging.ts';

const MAX_ATTEMPTS = 5;
const MAX_SENDERS = 8;
const BACKOFF_MS = 30_000;
const KEEP_FAILED_MS = 14 * 24 * 3600e3;

const cfg = (c: Channel) => channelConfig<WhatsAppConfig & { wabaId?: string }>(c);

/** Ids Meta put in the payload: phone numbers inside each change, and the account id of each entry. */
function payloadIds(body: any) {
  const ids = new Set<string>();
  for (const e of body?.entry ?? []) {
    if (e?.id) ids.add(String(e.id));
    for (const c of e?.changes ?? []) if (c?.value?.metadata?.phone_number_id) ids.add(String(c.value.metadata.phone_number_id));
  }
  return ids;
}

export function registerWebhookRoutes(app: FastifyInstance) {
  app.post('/webhooks/whatsapp', async (req, reply) => {
    const raw = req.rawBody ?? Buffer.alloc(0);
    const ids = payloadIds(req.body);
    // The signature decides trust. The payload only says which channels' secrets to check it with.
    const candidates = all<Channel>("SELECT * FROM channels WHERE type = 'whatsapp_cloud'").filter((c) => {
      const k = cfg(c);
      return (k.phoneNumberId && ids.has(k.phoneNumberId)) || (k.wabaId && ids.has(k.wabaId));
    });
    if (!candidates.length || !candidates.every((c) => verifySignature(raw, req.headers['x-hub-signature-256'], cfg(c).appSecret))) {
      return reply.status(401).send({ error: 'Bad signature' });
    }
    run(`UPDATE channels SET last_webhook_at = ? WHERE id IN (${candidates.map(() => '?').join(', ')})`, Date.now(), ...candidates.map((c) => c.id));
    const { messages, statuses, calls, callStatuses, templates } = parseWebhook(req.body);
    const live = candidates.filter((c) => c.enabled);
    const byPhone = (phoneNumberId: string) => live.find((c) => cfg(c).phoneNumberId === phoneNumberId);
    const safely = (what: string, fn: () => void) => { try { fn(); } catch (e) { console.error(`Webhook ${what} failed:`, e); } };

    for (const s of statuses) safely('status', () => {
      if (!applyStatus(s.externalId, s.status, s.error)) retryStatus(s.externalId, s.status, s.error);
    });
    for (const c of calls) safely('call', () => { const ch = byPhone(c.phoneNumberId); if (ch) onCallEvent(ch.id, c); });
    for (const s of callStatuses) safely('call status', () => onCallStatus(s.externalId, s.status));
    for (const t of templates) safely('template notice', () => {
      const marks = candidates.map(() => '?').join(', ');
      run(`UPDATE templates SET status = ? WHERE external_id = ? AND channel_id IN (${marks})`, t.status, t.externalId, ...candidates.map((c) => c.id));
    });

    const queued = messages.flatMap((m) => { const ch = byPhone(m.phoneNumberId); return ch ? [{ ch, m }] : []; });
    if (queued.length) {
      tx(() => {
        for (const { ch, m } of queued) {
          insert("INSERT INTO webhook_events(channel_id, sender, data, next_at, created_at) VALUES(?, ?, ?, ?, ?)", ch.id, m.from, JSON.stringify(m), 0, Date.now());
        }
      });
      void drainWebhooks();
    }
    return { ok: true };
  });
}

/** A receipt can beat the send call's own bookkeeping, so try again shortly. */
function retryStatus(externalId: string, status: string, error?: string) {
  for (const delay of [2000, 10_000]) {
    const t = setTimeout(() => { try { applyStatus(externalId, status, error); } catch { /* the database may be closed */ } }, delay);
    t.unref();
  }
}

interface Row { id: number; channel_id: number; sender: string; data: string; attempts: number }

async function processRow(r: Row, final: boolean) {
  const m = JSON.parse(r.data) as ParsedInbound;
  const channel = get<Channel>('SELECT * FROM channels WHERE id = ?', r.channel_id);
  if (!channel?.enabled) return; // switched off since it arrived
  if (m.externalId && get('SELECT 1 FROM messages WHERE external_id = ?', m.externalId)) return; // a retry: skip the download too
  if (m.system) {
    // The customer's number or user id changed: point the new one at the same contact. There is no message to store.
    if (m.system.bsuid || m.system.phone) {
      resolveContact({ phone: m.system.phone, bsuid: m.system.bsuid, previousBsuid: m.system.previousBsuid, username: m.username, name: m.name, moveNumber: m.system.type === 'user_changed_number' });
    }
    return;
  }
  if (m.reaction) {
    receiveReaction(channel.id, m.reaction.targetId, m.reaction.emoji);
    return;
  }
  let payload: unknown = {};
  let body = m.body;
  let kind = m.kind;
  if (m.location) payload = m.location;
  else if (m.contacts) payload = m.contacts;
  else if (m.mediaId) {
    try {
      const buf = await downloadMedia(cfg(channel), m.mediaId);
      const ext = inboundExt(buf, m.mime);
      payload = {
        mediaFile: saveMedia(buf, ext, { mime: baseMime(m.mime), name: m.fileName }), mime: baseMime(m.mime), fileName: m.fileName ?? 'attachment',
        mediaType: m.mediaType, ...(m.voice ? { voice: true } : {}),
      };
    } catch (e) {
      if (e instanceof MediaTooLarge) { kind = 'text'; body = '[file is too large to download]'; payload = {}; }
      else if (final) { kind = 'text'; body = '[media could not be downloaded]'; payload = {}; } // out of retries: keep the message rather than lose it
      else throw e;
    }
  }
  await receiveInbound({ channelId: channel.id, from: m.from, bsuid: m.bsuid, username: m.username, name: m.name, body, kind, payload, externalId: m.externalId, referral: m.referral, form: m.form, replyTo: m.replyTo });
}

async function runRow(r: Row) {
  run("UPDATE webhook_events SET state = 'running' WHERE id = ?", r.id);
  try {
    await processRow(r, r.attempts + 1 >= MAX_ATTEMPTS);
    run('DELETE FROM webhook_events WHERE id = ?', r.id);
  } catch (e) {
    const attempts = r.attempts + 1;
    run('UPDATE webhook_events SET state = ?, attempts = ?, next_at = ?, error = ? WHERE id = ?',
      attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', attempts, Date.now() + BACKOFF_MS * 2 ** r.attempts, String((e as Error).message ?? e).slice(0, 500), r.id);
  }
}

let inflight: Promise<void> | null = null;

/** Works through due rows: in order per sender, several senders at once. Overlapping calls share one run. */
export function drainWebhooks(): Promise<void> {
  if (inflight) return inflight;
  let finished = false;
  let p: Promise<void> | undefined;
  p = (async () => {
    try {
      for (;;) {
        const due = all<Row>("SELECT id, channel_id, sender, data, attempts FROM webhook_events WHERE state = 'pending' AND next_at <= ? ORDER BY id", Date.now());
        if (!due.length) break;
        const bySender = new Map<string, Row[]>();
        for (const r of due) bySender.set(`${r.channel_id}|${r.sender}`, [...(bySender.get(`${r.channel_id}|${r.sender}`) ?? []), r]);
        const queue = [...bySender.values()];
        await Promise.all(Array.from({ length: Math.min(MAX_SENDERS, queue.length) }, async () => {
          for (let rows = queue.shift(); rows; rows = queue.shift()) for (const r of rows) await runRow(r);
        }));
      }
    } catch (e) {
      console.error('Webhook drain failed:', e);
    }
    // No await since the last check for due rows, so nothing can slip in before this.
    finished = true;
    if (inflight === p) inflight = null;
  })();
  // A run with nothing due ends before this assignment, so it can't clear itself.
  if (!finished) inflight = p;
  return p;
}

/** After a crash, rows left running were interrupted: run them again. */
export function recoverWebhooks() {
  run("UPDATE webhook_events SET state = 'pending' WHERE state = 'running'");
}

export function pruneWebhooks(now = Date.now()) {
  run("DELETE FROM webhook_events WHERE state = 'failed' AND created_at < ?", now - KEEP_FAILED_MS);
}
