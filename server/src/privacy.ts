import type { User } from './auth.ts';
import { getSettings, parse } from './db.ts';
import { hasPhone } from './messaging.ts';

// --- Masking: agents see just enough of a customer's details to do the job ---
export const maskPhone = (p: string) => (p.length > 6 ? `${p.slice(0, 3)}${'•'.repeat(p.length - 6)}${p.slice(-3)}` : '•••');
export const maskEmail = (e: string) => (e ? `${e[0]}•••@${e.split('@')[1] ?? '•••'}` : '');

function luhn(digits: string) {
  let sum = 0;
  [...digits].reverse().forEach((d, i) => {
    let n = Number(d);
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  });
  return sum % 10 === 0;
}

export const maskCards = (text: string) =>
  text.replace(/\b\d(?:[ -]?\d){12,18}\b/g, (m) => {
    const d = m.replace(/\D/g, '');
    return luhn(d) ? `•••• •••• •••• ${d.slice(-4)}` : m;
  });

export const masks = (u: User) => u.role === 'agent' && getSettings().mask_for_agents;

/** What the UI shows as a contact's number. A hidden number shows the username, never the BSUID stored in its place. */
export const shownPhone = (u: User, c: { phone: string; username?: string }) =>
  !hasPhone(c.phone) ? (c.username ? `@${c.username}` : 'WhatsApp user') : masks(u) ? maskPhone(c.phone) : c.phone;

/** Field keys this user must not see. Agents never see sensitive fields, whatever the masking setting. */
export const hiddenFields = (u: User) => new Set(u.role === 'agent' ? getSettings().sensitive_fields.map((k) => String(k).toLowerCase()) : []);
export const HIDDEN = '•••';

export function hideFields(u: User, fields: Record<string, unknown>) {
  const hidden = hiddenFields(u);
  if (!hidden.size) return fields;
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, hidden.has(k.toLowerCase()) ? HIDDEN : v]));
}

/**
 * A message as this person may see it. Everything that shows a message to a person, or sends its text to a
 * model on their behalf, goes through here, so a hidden field can't leak by a side door.
 */
export function redactFor(u: User, m: any) {
  const payload = typeof m.payload === 'string' ? parse<any>(m.payload, {}) : (m.payload ?? {});
  const masked = masks(u);
  if (m.kind === 'contacts' && masked && Array.isArray(payload)) {
    for (const c of payload) c.phones = (c.phones ?? []).map((p: string) => maskPhone(p));
  }
  if (masked && payload?.replyTo?.preview) payload.replyTo.preview = maskCards(String(payload.replyTo.preview));
  let body = masked ? maskCards(m.body ?? '') : (m.body ?? '');
  const hidden = hiddenFields(u);
  if (payload?.answers && hidden.size) {
    // Form answers are copied into the bubble text too, so hide them in both places.
    payload.answers = hideFields(u, payload.answers);
    body = String(body).split('\n').map((line: string) => {
      const key = line.split(': ')[0].toLowerCase().replaceAll(' ', '_');
      return line.includes(': ') && hidden.has(key) ? `${line.split(': ')[0]}: ${HIDDEN}` : line;
    }).join('\n');
  }
  return { ...m, payload, body };
}
