import { all, get, getSettings, insert, parse, run, tx } from './db.ts';
import { publish } from './events.ts';
import { ensureConversation, hasConsent, send } from './messaging.ts';
import { buildTemplateComponents } from './templates.ts';

export interface Rule { field: string; op: string; value?: string }
export interface Contact { id: number; name: string; phone: string; email: string; tags: string; fields: string; opted_in: number; opted_out_at: number | null; created_at: number }

export function ruleMatches(c: Contact, r: Rule, now = Date.now()): boolean {
  const want = String(r.value ?? '').toLowerCase();
  if (r.field === 'tag') {
    const has = parse<string[]>(c.tags, []).some((t) => t.toLowerCase() === want);
    return r.op === 'not_equals' ? !has : has;
  }
  if (r.field === 'created_days') return (now - c.created_at) / 864e5 <= Number(r.value);
  const fields = parse<Record<string, string>>(c.fields, {});
  const raw = r.field in c && ['name', 'phone', 'email'].includes(r.field) ? (c as any)[r.field] : fields[r.field];
  const actual = String(raw ?? '').toLowerCase();
  switch (r.op) {
    case 'equals': return actual === want;
    case 'not_equals': return actual !== want;
    case 'exists': return actual !== '';
    default: return actual.includes(want);
  }
}

export function segmentContacts(segmentId: number | null): Contact[] {
  const contacts = all<Contact>('SELECT * FROM contacts');
  if (!segmentId) return contacts;
  const s = get<{ match: string; rules: string }>('SELECT match, rules FROM segments WHERE id = ?', segmentId);
  if (!s) return [];
  const rules = parse<Rule[]>(s.rules, []);
  if (!rules.length) return contacts;
  return contacts.filter((c) => (s.match === 'any' ? rules.some((r) => ruleMatches(c, r)) : rules.every((r) => ruleMatches(c, r))));
}

/** Why a contact must not get this broadcast. Consent and frequency limits are not optional. */
export function suppressionReason(c: Contact, capHours: number, now = Date.now()): string | null {
  if (c.opted_out_at) return 'opted_out';
  if (!c.opted_in) return 'no_opt_in';
  if (capHours > 0) {
    const recent = get(
      `SELECT 1 FROM broadcast_recipients r JOIN messages m ON m.id = r.message_id JOIN broadcasts b ON b.id = r.broadcast_id
       WHERE r.contact_id = ? AND r.state IN ('sent', 'unknown') AND m.created_at > ? LIMIT 1`,
      c.id, now - capHours * 3600e3,
    );
    if (recent) return 'frequency_cap';
  }
  return null;
}

/** Everyone a broadcast would reach and why each of the rest is skipped. Launch and the preview share this, so they cannot disagree. */
export function planAudience(segmentId: number | null, audience?: Contact[]) {
  const cap = getSettings().broadcast_cap_hours;
  return (audience ?? segmentContacts(segmentId)).map((c) => ({ contact: c, reason: suppressionReason(c, cap) }));
}

export function previewAudience(segmentId: number | null, templateId?: number | null) {
  const plan = planAudience(segmentId);
  const skipped: Record<string, number> = {};
  for (const p of plan) if (p.reason) skipped[p.reason] = (skipped[p.reason] ?? 0) + 1;
  const reachable = plan.filter((p) => !p.reason).map((p) => p.contact);
  const result: { total: number; willSend: number; skipped: Record<string, number>; samples: { name: string; text: string }[]; missing: number } = {
    total: plan.length, willSend: reachable.length, skipped, samples: [], missing: 0,
  };
  const t = templateId ? get<any>('SELECT * FROM templates WHERE id = ?', templateId) : undefined;
  if (t) {
    // The same fill-in the send uses, so what the preview shows is what each person would read.
    const built = reachable.map((c) => ({ c, b: buildTemplateComponents(t, c, { headerMediaId: 'preview' }) }));
    result.missing = built.filter(({ b }) => b.missing.length || b.needsMedia).length;
    result.samples = built.slice(0, 3).map(({ c, b }) => ({ name: c.name, text: b.text }));
  }
  return result;
}

/** Freezes the audience and starts sending on the next scheduler tick. */
export function launch(broadcastId: number, audience?: Contact[]) {
  const b = get<any>('SELECT * FROM broadcasts WHERE id = ?', broadcastId);
  if (!b) throw new Error('Broadcast not found');
  const t = get<{ status: string }>('SELECT status FROM templates WHERE id = ?', b.template_id);
  if (t?.status !== 'APPROVED') throw new Error('Only approved templates can be broadcast');
  tx(() => {
    for (const { contact: c, reason } of planAudience(b.segment_id, audience)) {
      run(
        'INSERT OR IGNORE INTO broadcast_recipients(broadcast_id, contact_id, state, reason) VALUES(?, ?, ?, ?)',
        broadcastId, c.id, reason ? 'skipped' : 'pending', reason,
      );
    }
    run("UPDATE broadcasts SET status = 'sending', started_at = ? WHERE id = ?", Date.now(), broadcastId);
  });
  publish({ type: 'broadcast', id: broadcastId });
}

/** After a crash we can't tell whether a recipient being sent to got the message. Never guess: don't send again. */
export function recoverBroadcasts() {
  run("UPDATE broadcast_recipients SET state = 'unknown', reason = 'Interrupted while sending' WHERE state = 'sending'");
}

const CONCURRENCY = 5;
const MAX_ATTEMPTS = 5;
/** Meta's "slow down" family: rate limits and pair limits. */
const RETRY_CODES = new Set(['4', '80007', '130429', '131056', 'http_429']);

function parseFailure(code: string | null | undefined) {
  const [base = '', retry] = String(code ?? '').split(';retry=');
  return { base, retryAfter: retry ? Number(retry) : 0 };
}

/**
 * One recipient, at most once. The row is claimed before anything is sent, so a crash leaves
 * `sending` behind and never a second message.
 */
async function sendOne(b: any, r: { id: number; contact_id: number; attempts: number }) {
  if (!run("UPDATE broadcast_recipients SET state = 'sending' WHERE id = ? AND state = 'pending'", r.id).changes) return;
  const release = () => run("UPDATE broadcast_recipients SET state = 'pending' WHERE id = ?", r.id);
  const live = get<{ status: string; hold_until: number }>('SELECT status, hold_until FROM broadcasts WHERE id = ?', b.id);
  if (live?.status !== 'sending' || live.hold_until > Date.now()) return release(); // paused, cancelled or waiting out a rate limit
  // Re-checked at send time: consent may have changed since the audience froze.
  const k = get<{ opted_in: number; opted_out_at: number | null }>('SELECT opted_in, opted_out_at FROM contacts WHERE id = ?', r.contact_id);
  if (!k || !hasConsent(k)) {
    run("UPDATE broadcast_recipients SET state = 'skipped', reason = ? WHERE id = ?", k?.opted_out_at ? 'opted_out' : 'no_opt_in', r.id);
    return;
  }
  let messageId: number;
  try {
    messageId = await send(ensureConversation(r.contact_id, b.channel_id), { kind: 'template', templateId: b.template_id }, { via: 'broadcast' });
  } catch (e) {
    run("UPDATE broadcast_recipients SET state = 'failed', reason = ? WHERE id = ?", (e as Error).message, r.id);
    return;
  }
  const m = get<{ status: string; error: string | null; error_code: string | null }>('SELECT status, error, error_code FROM messages WHERE id = ?', messageId)!;
  if (m.status !== 'failed') {
    run("UPDATE broadcast_recipients SET message_id = ?, state = 'sent', reason = NULL WHERE id = ?", messageId, r.id);
    return;
  }
  const { base, retryAfter } = parseFailure(m.error_code);
  if (RETRY_CODES.has(base)) {
    const attempts = r.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      run("UPDATE broadcast_recipients SET message_id = ?, state = 'failed', attempts = ?, reason = ? WHERE id = ?", messageId, attempts, m.error, r.id);
      return;
    }
    // Nothing was delivered, so take the failed bubble out of the chat and try again later.
    const next = Date.now() + (retryAfter ? retryAfter * 1000 : 30_000 * 2 ** r.attempts);
    run('DELETE FROM messages WHERE id = ?', messageId);
    run("UPDATE broadcast_recipients SET state = 'pending', attempts = ?, next_at = ?, message_id = NULL WHERE id = ?", attempts, next, r.id);
    run('UPDATE broadcasts SET hold_until = MAX(hold_until, ?) WHERE id = ?', next, b.id);
  } else if (base === 'network' || base.startsWith('http_5')) {
    run("UPDATE messages SET error = ? WHERE id = ?", "Couldn't confirm whether this was delivered", messageId);
    run("UPDATE broadcast_recipients SET message_id = ?, state = 'unknown', reason = ? WHERE id = ?", messageId, m.error, r.id);
  } else {
    run("UPDATE broadcast_recipients SET message_id = ?, state = 'failed', reason = ? WHERE id = ?", messageId, m.error, r.id);
  }
}

let running: Promise<void> | null = null;

/** Starts due broadcasts and sends a rate-limited slice of each active one. Overlapping calls share one run. */
export function tickBroadcasts(): Promise<void> {
  if (running) return running;
  const p = (async () => {
    for (const b of all<{ id: number }>("SELECT id FROM broadcasts WHERE status = 'scheduled' AND scheduled_at <= ?", Date.now())) {
      try {
        launch(b.id);
      } catch (e) {
        run("UPDATE broadcasts SET status = 'failed' WHERE id = ?", b.id);
        console.warn(`Broadcast ${b.id} failed to start: ${(e as Error).message}`);
      }
    }
    let budget = getSettings().broadcast_rate_per_tick;
    for (const b of all<any>("SELECT * FROM broadcasts WHERE status = 'sending' AND hold_until <= ? ORDER BY id", Date.now())) {
      const queue = all<{ id: number; contact_id: number; attempts: number }>(
        "SELECT id, contact_id, attempts FROM broadcast_recipients WHERE broadcast_id = ? AND state = 'pending' AND next_at <= ? ORDER BY id LIMIT ?", b.id, Date.now(), budget,
      );
      budget -= queue.length;
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
        for (let r = queue.shift(); r; r = queue.shift()) {
          try {
            await sendOne(b, r);
          } catch (e) {
            // Not knowing what happened is not the same as failing. Don't risk a second message.
            console.error(`Broadcast ${b.id}: recipient ${r.id}`, e);
            run("UPDATE broadcast_recipients SET state = 'unknown', reason = ? WHERE id = ? AND state = 'sending'", (e as Error).message, r.id);
          }
        }
      }));
      if (!get("SELECT 1 FROM broadcast_recipients WHERE broadcast_id = ? AND state IN ('pending', 'sending') LIMIT 1", b.id) && get<any>('SELECT status FROM broadcasts WHERE id = ?', b.id)?.status === 'sending') {
        run("UPDATE broadcasts SET status = 'done', finished_at = ? WHERE id = ?", Date.now(), b.id);
      }
      publish({ type: 'broadcast', id: b.id });
      if (budget <= 0) break;
    }
  })().finally(() => { running = null; });
  running = p;
  return p;
}

const STAT_COLUMNS = `COUNT(*) total,
  SUM(r.state = 'skipped') skipped, SUM(r.state IN ('pending', 'sending')) pending, SUM(r.state = 'unknown') unknown,
  SUM(r.state = 'failed' OR (m.status = 'failed' AND r.state != 'unknown')) failed,
  SUM(m.status IN ('sent','delivered','read','acted')) sent,
  SUM(m.status IN ('delivered','read','acted')) delivered,
  SUM(m.status IN ('read','acted')) read,
  SUM(m.status = 'acted') acted`;

const toStats = (r: any) => Object.fromEntries(Object.keys(r).filter((k) => k !== 'broadcast_id').map((k) => [k, Number(r[k] ?? 0)])) as Record<string, number>;
const EMPTY_STATS = toStats({ total: 0, skipped: 0, pending: 0, unknown: 0, failed: 0, sent: 0, delivered: 0, read: 0, acted: 0 });

/** Stats for every broadcast in one grouped query, for the list page. */
export function broadcastStatsAll(): Map<number, Record<string, number>> {
  const rows = all<any>(`SELECT r.broadcast_id, ${STAT_COLUMNS} FROM broadcast_recipients r LEFT JOIN messages m ON m.id = r.message_id GROUP BY r.broadcast_id`);
  return new Map(rows.map((r) => [Number(r.broadcast_id), toStats(r)]));
}

export const broadcastStats = (id: number) =>
  toStats(get<any>(`SELECT ${STAT_COLUMNS} FROM broadcast_recipients r LEFT JOIN messages m ON m.id = r.message_id WHERE r.broadcast_id = ?`, id) ?? EMPTY_STATS);

const RETARGET: Record<string, string> = {
  not_read: "m.status IN ('sent','delivered')",
  read_no_action: "m.status = 'read'",
  acted: "m.status = 'acted'",
};

/** Creates a follow-up draft aimed at one slice of the funnel. */
export function retarget(id: number, audience: string, templateId: number, userId: number) {
  const where = RETARGET[audience];
  if (!where) throw new Error('Unknown audience');
  const b = get<any>('SELECT * FROM broadcasts WHERE id = ?', id);
  if (!b) throw new Error('Broadcast not found');
  const contacts = all<Contact>(
    `SELECT k.* FROM broadcast_recipients r JOIN messages m ON m.id = r.message_id JOIN contacts k ON k.id = r.contact_id WHERE r.broadcast_id = ? AND ${where}`, id,
  );
  const newId = insert(
    "INSERT INTO broadcasts(name, template_id, channel_id, status, parent_id, created_by, created_at) VALUES(?, ?, ?, 'draft', ?, ?, ?)",
    `${b.name} (retarget: ${audience.replaceAll('_', ' ')})`, templateId, b.channel_id, id, userId, Date.now(),
  );
  launch(newId, contacts);
  return newId;
}
