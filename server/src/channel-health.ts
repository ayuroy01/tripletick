import { isIP } from 'node:net';
import { channelConfig, type Channel } from './channels/index.ts';
import { debugToken, graphGet, type WhatsAppConfig } from './channels/whatsapp.ts';
import { config } from './config.ts';
import { all, get } from './db.ts';
import { isPrivateAddress } from './netguard.ts';

export interface Check { id: string; state: 'ok' | 'warn' | 'fail' | 'unknown'; title: string; fix: string; action?: 'subscribe' }

const NEEDED = ['whatsapp_business_messaging', 'whatsapp_business_management'];
const DAY = 86400e3;
const TTL = 60_000;
const cache = new Map<number, { at: number; checks: Check[] }>();
export const clearHealthCache = (channelId?: number) => { if (channelId) cache.delete(channelId); else cache.clear(); };

/** Nothing that leaves here may contain the token, even if Meta's own error text echoes it. */
const scrub = (text: string, cfg: WhatsAppConfig) => [cfg.accessToken, cfg.appSecret, cfg.verifyToken].filter((s) => s && s.length > 3).reduce((t, s) => t.split(s).join('•••'), text);
const unknown = (id: string, title: string, e: unknown, cfg: WhatsAppConfig): Check => ({
  id, state: 'unknown', title: `${title}: could not check`, fix: `Meta did not answer, so this is not a problem on your side yet. ${scrub((e as Error).message ?? '', cfg)}`.trim(),
});

async function tokenCheck(cfg: WhatsAppConfig): Promise<Check> {
  let d: any;
  try { d = (await debugToken(cfg)).data ?? {}; } catch (e) { return unknown('token', 'Access token', e, cfg); }
  const granted = new Set<string>([...(d.scopes ?? []), ...(d.granular_scopes ?? []).map((g: any) => g.scope)]);
  const missing = NEEDED.filter((s) => !granted.has(s));
  const expires = Number(d.expires_at) * 1000;
  if (d.is_valid === false) return { id: 'token', state: 'fail', title: 'The access token is not valid, or has expired', fix: 'Make a new token in Meta (System users, Generate token) and paste it into this channel.' };
  if (missing.length) return { id: 'token', state: 'fail', title: `The access token is missing ${missing.join(' and ')}`, fix: 'Generate the token again and tick both whatsapp_business_messaging and whatsapp_business_management.' };
  if (expires > 0) {
    const days = Math.ceil((expires - Date.now()) / DAY);
    if (days <= 7) return { id: 'token', state: 'warn', title: `The access token runs out in ${days} days`, fix: 'Make a long-lived token with a system user, so messaging does not stop.' };
    return { id: 'token', state: 'ok', title: `The access token works (expires in ${days} days)`, fix: '' };
  }
  return { id: 'token', state: 'ok', title: 'The access token works and does not expire', fix: '' };
}

async function numberCheck(cfg: WhatsAppConfig): Promise<Check> {
  let n: any;
  try { n = await graphGet(cfg, `${cfg.phoneNumberId}?fields=verified_name,quality_rating,status`); } catch (e) { return unknown('number', 'Phone number', e, cfg); }
  // Not every account answers these two, and asking for a field Meta doesn't know fails the whole call. So they are asked for apart.
  let extra: any = {};
  try { extra = await graphGet(cfg, `${cfg.phoneNumberId}?fields=throughput,messaging_limit_tier`); } catch { /* best effort */ }
  const tier = extra.messaging_limit_tier ? String(extra.messaging_limit_tier).replace(/^TIER_/, '').replace(/^MESSAGING_LIMIT_TIER_/, '') : '';
  const quality = String(n.quality_rating ?? 'UNKNOWN').toUpperCase();
  const status = String(n.status ?? 'UNKNOWN').toUpperCase();
  const label = `${n.verified_name ?? 'This number'}: ${status.toLowerCase()}, quality ${quality}${tier ? `, limit ${tier} customers a day` : ''}`;
  if (status !== 'CONNECTED' && status !== 'UNKNOWN') return { id: 'number', state: 'fail', title: label, fix: `WhatsApp reports this number as ${status.toLowerCase()}. Open WhatsApp Manager in Meta Business Suite to see why.` };
  if (quality === 'RED') return { id: 'number', state: 'fail', title: label, fix: 'Customers are blocking or reporting your messages. Send fewer broadcasts and only to people who asked for them.' };
  if (quality === 'YELLOW') return { id: 'number', state: 'warn', title: label, fix: 'Quality is slipping. Slow down broadcasts and check that every contact opted in.' };
  return { id: 'number', state: 'ok', title: label, fix: '' };
}

async function subscriptionCheck(cfg: WhatsAppConfig): Promise<Check> {
  let r: any;
  try { r = await graphGet(cfg, `${cfg.wabaId}/subscribed_apps`); } catch (e) { return unknown('subscription', 'App subscription', e, cfg); }
  const apps: unknown[] = r.data ?? [];
  // Meta wraps each entry, so look for our app id anywhere in it instead of depending on the wrapper's shape.
  const ours = cfg.appId ? apps.some((a) => JSON.stringify(a).includes(`"${cfg.appId}"`)) : apps.length > 0;
  return ours
    ? { id: 'subscription', state: 'ok', title: 'Triple Tick is subscribed to this WhatsApp account', fix: '' }
    : { id: 'subscription', state: 'fail', title: 'Triple Tick is not subscribed to this WhatsApp account, so no messages will arrive', fix: 'Subscribe the app. This is a single click.', action: 'subscribe' };
}

function webhookCheck(c: Channel): Check {
  if (!c.last_webhook_at) return { id: 'webhook', state: 'warn', title: 'Meta has not contacted this server yet', fix: 'Paste the webhook address and verify token into your Meta app, then send a message to your number.' };
  const days = (Date.now() - c.last_webhook_at) / DAY;
  if (days > 1) return { id: 'webhook', state: 'warn', title: `Nothing from Meta for ${Math.floor(days)} days`, fix: 'That is fine for a quiet number. If customers are writing and nothing arrives, check the webhook in your Meta app.' };
  return { id: 'webhook', state: 'ok', title: 'Meta reached this server in the last day', fix: '' };
}

function failedEventsCheck(c: Channel): Check {
  const n = get<{ n: number }>("SELECT COUNT(*) n FROM webhook_events WHERE channel_id = ? AND state = 'failed'", c.id)!.n;
  return n
    ? { id: 'failed_events', state: 'fail', title: `${n} incoming ${n === 1 ? 'message' : 'messages'} could not be saved`, fix: 'The server log says why. These are kept for 14 days.' }
    : { id: 'failed_events', state: 'ok', title: 'Every incoming message was saved', fix: '' };
}

export function publicUrlCheck(url = config.publicUrl): Check {
  const bad = (title: string, fix: string): Check => ({ id: 'public_url', state: 'fail', title, fix });
  if (!url) return bad('No public address is set', 'Set TT_PUBLIC_URL to the https address customers and Meta reach this server at.');
  let u: URL;
  try { u = new URL(url); } catch { return bad('The public address is not a web address', 'Set TT_PUBLIC_URL to something like https://chat.example.com.'); }
  if (u.protocol !== 'https:') return bad('The public address is not https', 'Meta only sends webhooks to https addresses. Put the server behind HTTPS.');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || (isIP(host) && isPrivateAddress(host))) return bad('The public address only works inside your network', 'Meta cannot reach it. Use a public domain name.');
  return { id: 'public_url', state: 'ok', title: `Public address ${u.origin}`, fix: '' };
}

function templatesCheck(c: Channel): Check {
  const rows = all<{ status: string; n: number }>('SELECT status, COUNT(*) n FROM templates WHERE channel_id = ? GROUP BY status', c.id);
  const count = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  const summary = rows.map((r) => `${r.n} ${r.status.toLowerCase()}`).join(', ') || 'none yet';
  if (!count.APPROVED) return { id: 'templates', state: 'warn', title: `Templates: ${summary}`, fix: 'You need an approved template to message anyone who has not written in the last 24 hours. Sync, or make one.' };
  const trouble = (count.PAUSED ?? 0) + (count.DISABLED ?? 0) + (count.REJECTED ?? 0);
  return { id: 'templates', state: trouble ? 'warn' : 'ok', title: `Templates: ${summary}`, fix: trouble ? 'Some templates cannot be sent. Open the Templates tab.' : '' };
}

/** The same checks the health page shows, run on credentials that are not saved yet. Only the two that need nothing else. */
export async function checkCredentials(cfg: WhatsAppConfig): Promise<Check[]> {
  return [await tokenCheck(cfg), await numberCheck(cfg)];
}

export async function channelHealth(c: Channel, now = Date.now()): Promise<Check[]> {
  const hit = cache.get(c.id);
  if (hit && now - hit.at < TTL) return hit.checks;
  const cfg = channelConfig<WhatsAppConfig>(c);
  const [token, number, subscription] = await Promise.all([tokenCheck(cfg), numberCheck(cfg), subscriptionCheck(cfg)]);
  const checks = [token, number, subscription, webhookCheck(c), failedEventsCheck(c), publicUrlCheck(), templatesCheck(c)];
  cache.set(c.id, { at: now, checks });
  return checks;
}
