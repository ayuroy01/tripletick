import { tickBroadcasts } from './broadcasts.ts';
import { expireRinging } from './calls.ts';
import { tickConnectors } from './connectors.ts';
import { wakeSleepingBots } from './bots.ts';
import { all, run } from './db.ts';
import { publish, emitWebhook } from './events.ts';
import { addSystemNote } from './messaging.ts';
import { drainWebhooks, pruneWebhooks } from './webhooks.ts';

let lastTickAt = Date.now();
export const noteTick = (at = Date.now()) => { lastTickAt = at; };
export const lastTick = () => lastTickAt;

/** One failing job must never stop the others, so every job and every row is guarded. */
async function safely(name: string, fn: () => unknown) {
  try {
    await fn();
  } catch (e) {
    console.error(`Scheduler job "${name}" failed:`, e);
  }
}

async function each<T>(name: string, rows: T[], fn: (row: T) => unknown) {
  for (const row of rows) await safely(name, () => fn(row));
}

/** Everything quick and time-sensitive. Broadcasts and connectors are slow, so they run on their own. */
export async function tickCore(now = Date.now()) {
  await safely('reminders', () => each('reminder', all<any>('SELECT * FROM reminders WHERE done = 0 AND due_at <= ?', now), (r) => {
    run('UPDATE reminders SET done = 1 WHERE id = ?', r.id);
    addSystemNote(r.conversation_id, `Reminder: ${r.text}`);
    publish({ type: 'reminder', userId: r.user_id, conversationId: r.conversation_id, text: r.text });
  }));
  await safely('snooze', () => each('snooze', all<{ id: number }>("SELECT id FROM conversations WHERE status = 'snoozed' AND snooze_until <= ?", now), (c) => {
    run("UPDATE conversations SET status = 'open', snooze_until = NULL WHERE id = ?", c.id);
    publish({ type: 'conversation', id: c.id });
  }));
  await safely('sla', () => each('sla', all<{ id: number }>(
    "SELECT id FROM conversations WHERE sla_breached = 0 AND status = 'open' AND first_response_at IS NULL AND sla_due_at IS NOT NULL AND sla_due_at <= ?", now,
  ), (c) => {
    run('UPDATE conversations SET sla_breached = 1 WHERE id = ?', c.id);
    addSystemNote(c.id, 'SLA breached: nobody replied in time');
    emitWebhook('sla.breached', { conversationId: c.id });
    publish({ type: 'conversation', id: c.id });
  }));
  await safely('webhooks', () => { void drainWebhooks(); pruneWebhooks(now); });
  await safely('calls', () => expireRinging(now));
  await safely('bots', () => wakeSleepingBots());
  noteTick();
}

/** Runs every job once, in order, and waits for all of them. */
export async function tick(now = Date.now()) {
  await tickCore(now);
  await safely('connectors', () => tickConnectors(now));
  await safely('broadcasts', () => tickBroadcasts());
}

/** A loop that never overlaps itself: a slow run just delays its own next one. */
function loop(name: string, fn: () => Promise<unknown>, intervalMs: number) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await fn();
    } catch (e) {
      console.error(`Scheduler loop "${name}" failed:`, e);
    } finally {
      busy = false;
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function startScheduler(intervalMs = 2000) {
  const stops = [
    loop('core', () => tickCore(), intervalMs),
    loop('broadcasts', () => tickBroadcasts(), intervalMs),
    loop('connectors', () => tickConnectors(Date.now()), intervalMs),
  ];
  return () => stops.forEach((stop) => stop());
}
