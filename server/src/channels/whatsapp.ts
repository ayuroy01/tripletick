import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { config } from '../config.ts';
import { MAX_INBOUND } from '../media.ts';
import { channelConfig, type Channel, type ChannelAdapter, type Outbound } from './index.ts';

export interface WhatsAppConfig { phoneNumberId: string; wabaId: string; accessToken: string; appSecret: string; verifyToken: string; /** Meta app id. Only needed to upload sample media when submitting a template with an image, video or document header. */ appId?: string }

const graph = (path: string) => `https://graph.facebook.com/${config.graphVersion}/${path}`;

/** What went wrong calling Meta, in the terms a caller needs to decide whether to try again. */
export class WhatsAppError extends Error {
  code?: number;
  status?: number;
  /** Seconds Meta asked us to wait, from the Retry-After header. */
  retryAfter?: number;
  /** The request never got an answer (timeout, dropped connection), so we can't know if it was delivered. */
  network = false;
}

const call = (cfg: WhatsAppConfig, path: string, init: RequestInit = {}) => callUrl(cfg, graph(path), init);

/** The one place the access token leaves the server, so it only ever goes to Meta's Graph API. */
async function callUrl(cfg: WhatsAppConfig, url: string, init: RequestInit = {}) {
  const host = new URL(url).hostname;
  if (host !== 'graph.facebook.com') throw new WhatsAppError(`Refusing to call ${host} with the WhatsApp access token`);
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: { authorization: `Bearer ${cfg.accessToken}`, ...init.headers },
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw Object.assign(new WhatsAppError((e as Error).message || 'Could not reach WhatsApp'), { network: true });
  }
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const retryAfter = Number(res.headers.get('retry-after'));
    throw Object.assign(new WhatsAppError(metaMessage(json) ?? `WhatsApp API returned ${res.status}`), {
      code: json?.error?.code, status: res.status, ...(retryAfter > 0 ? { retryAfter } : {}),
    });
  }
  return json;
}

const postJson = (cfg: WhatsAppConfig, path: string, body: unknown) =>
  call(cfg, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** Meta's own explanation first: it says why a template was rejected, where the generic message does not. */
const metaMessage = (json: any) => json?.error?.error_user_msg ?? json?.error?.message;

async function uploadMedia(cfg: WhatsAppConfig, m: Extract<Outbound, { kind: 'media' }>): Promise<string> {
  const form = new FormData();
  form.set('messaging_product', 'whatsapp');
  form.set('file', new Blob([await readFile(m.filePath)], { type: m.mime }), m.fileName);
  return (await call(cfg, `${cfg.phoneNumberId}/media`, { method: 'POST', body: form })).id;
}

/** Builds the Cloud API message body. WhatsApp allows at most 3 reply buttons of 20 characters. */
export async function toCloudPayload(cfg: WhatsAppConfig, m: Outbound) {
  // Customers whose number is hidden are stored as '@<BSUID>' and are addressed with `recipient`.
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', ...(m.replyTo ? { context: { message_id: m.replyTo } } : {}), ...(m.to.startsWith('@') ? { recipient: m.to.slice(1) } : { to: m.to.replace(/\D/g, '') }) };
  switch (m.kind) {
    case 'text':
      return { ...base, type: 'text', text: { body: m.body, preview_url: true } };
    case 'media': {
      const id = await uploadMedia(cfg, m);
      if (m.mime.startsWith('image/')) return { ...base, type: 'image', image: { id, caption: m.body } };
      if (m.mime.startsWith('audio/')) return { ...base, type: 'audio', audio: { id } }; // WhatsApp allows no caption on audio
      if (m.mime.startsWith('video/')) return { ...base, type: 'video', video: { id, caption: m.body } };
      return { ...base, type: 'document', document: { id, caption: m.body, filename: m.fileName } };
    }
    case 'reaction':
      return { ...base, type: 'reaction', reaction: { message_id: m.targetExternalId, emoji: m.emoji } };
    case 'buttons':
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'button',
          body: { text: m.body },
          action: { buttons: m.options.slice(0, 3).map((title, i) => ({ type: 'reply', reply: { id: `opt_${i}`, title: title.slice(0, 20) } })) },
        },
      };
    case 'flow':
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'flow',
          body: { text: m.body },
          action: {
            name: 'flow',
            parameters: {
              flow_message_version: '3', flow_id: m.flowId, flow_cta: m.cta, flow_token: m.token, flow_action: 'navigate',
              ...(m.screen ? { flow_action_payload: { screen: m.screen } } : {}),
            },
          },
        },
      };
    case 'call_permission':
      return { ...base, type: 'interactive', interactive: { type: 'call_permission_request', body: { text: m.body }, action: { name: 'call_permission_request' } } };
    case 'template':
      return { ...base, type: 'template', template: { name: m.name, language: { code: m.language }, components: m.components } };
  }
}

export const whatsappCloud: ChannelAdapter = {
  async uploadHeader(channel: Channel, file) {
    const cfg = channelConfig<WhatsAppConfig>(channel);
    return uploadMedia(cfg, { kind: 'media', to: '', body: '', filePath: file.path, mime: file.mime, fileName: file.name });
  },
  async markRead(channel: Channel, externalId: string) {
    const cfg = channelConfig<WhatsAppConfig>(channel);
    await postJson(cfg, `${cfg.phoneNumberId}/messages`, { messaging_product: 'whatsapp', status: 'read', message_id: externalId });
  },
  async send(channel: Channel, message: Outbound) {
    const cfg = channelConfig<WhatsAppConfig>(channel);
    const res = await postJson(cfg, `${cfg.phoneNumberId}/messages`, await toCloudPayload(cfg, message));
    return { externalId: res.messages?.[0]?.id ?? '' };
  },
};

/** Meta signs the raw body with the app secret. The comparison must be constant time. */
export function verifySignature(raw: Buffer, header: unknown, appSecret: string): boolean {
  if (typeof header !== 'string' || !appSecret) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', appSecret).update(raw).digest('hex')}`);
  const actual = Buffer.from(header);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface ParsedInbound {
  phoneNumberId: string; from: string; bsuid?: string; username?: string; name: string; externalId: string;
  kind: 'text' | 'media' | 'location' | 'contacts'; body: string; mediaId?: string; mime?: string; fileName?: string;
  /** Which kind of file it is on WhatsApp: image, audio, video, sticker or document. */
  mediaType?: string; voice?: boolean;
  location?: { lat: number; lng: number; name: string; address: string };
  contacts?: { name: string; phones: string[] }[];
  /** A reaction is not a message: it decorates the message with this external id. An empty emoji removes it. */
  reaction?: { targetId: string; emoji: string };
  /** External id of the message this one answers. */
  replyTo?: string;
  /** A notice that the customer's number or user id changed. It carries no message of its own. */
  system?: { type: string; bsuid?: string; previousBsuid?: string; phone?: string };
  referral?: { source: string; headline: string; clickId?: string };
  form?: Record<string, unknown>;
}
export interface ParsedCall { phoneNumberId: string; externalId: string; event: string; direction: string; from: string; bsuid?: string; username?: string; to: string; name: string; sdp?: string; status?: string }
export interface ParsedCallStatus { externalId: string; status: string }
export interface ParsedTemplate { externalId: string; status: string }
export interface ParsedStatus { externalId: string; status: string; error?: string }

/** Flattens a Cloud API webhook into inbound messages and delivery statuses. */
export function parseWebhook(payload: any) {
  const messages: ParsedInbound[] = [];
  const statuses: ParsedStatus[] = [];
  const calls: ParsedCall[] = [];
  const callStatuses: ParsedCallStatus[] = [];
  const templates: ParsedTemplate[] = [];
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const v = change?.value;
      if (change?.field === 'message_template_status_update' && v?.message_template_id != null) {
        templates.push({ externalId: String(v.message_template_id), status: String(v.event ?? '').toUpperCase() });
        continue;
      }
      const phoneNumberId = String(v?.metadata?.phone_number_id ?? '');
      // Contacts are matched by number or by BSUID, since either may be missing.
      const profiles = new Map<string, { name: string; username: string }>();
      for (const c of v?.contacts ?? []) {
        const p = { name: c.profile?.name ?? '', username: c.profile?.username ?? '' };
        if (c.wa_id) profiles.set(String(c.wa_id), p);
        if (c.user_id) profiles.set(String(c.user_id), p);
      }
      const profile = (phone?: string, bsuid?: string) => profiles.get(String(phone ?? '')) ?? profiles.get(String(bsuid ?? '')) ?? { name: '', username: '' };
      for (const m of v?.messages ?? []) {
        const bsuid: string | undefined = m.from_user_id ?? m.system?.user_id ?? undefined;
        const sys = m.type === 'system' || m.system ? m.system : undefined;
        if (!m.from && !bsuid) continue; // nobody to attribute it to
        if (sys) {
          const known = profile(sys.wa_id, bsuid);
          messages.push({
            phoneNumberId, from: sys.wa_id ? `+${sys.wa_id}` : '', bsuid, username: known.username, name: known.name, externalId: m.id ?? '',
            kind: 'text', body: '', system: { type: String(sys.type ?? ''), bsuid, previousBsuid: sys.previous_user_id, phone: sys.wa_id ? `+${sys.wa_id}` : undefined },
          });
          continue;
        }
        const media = m[m.type]?.id ? m[m.type] : undefined;
        const flow = m.interactive?.nfm_reply;
        const body = m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? media?.caption ?? '';
        const who = { phoneNumberId, from: m.from ? `+${m.from}` : '', bsuid, username: profile(m.from, bsuid).username || undefined, name: profile(m.from, bsuid).name, externalId: m.id };
        if (m.type === 'reaction' && m.reaction?.message_id) {
          messages.push({ ...who, kind: 'text', body: '', reaction: { targetId: String(m.reaction.message_id), emoji: String(m.reaction.emoji ?? '') } });
          continue;
        }
        const loc = m.type === 'location' ? m.location : undefined;
        const shared = m.type === 'contacts' && Array.isArray(m.contacts)
          ? m.contacts.map((c: any) => ({ name: String(c?.name?.formatted_name ?? c?.name?.first_name ?? ''), phones: (c?.phones ?? []).map((p: any) => String(p?.phone ?? '')).filter(Boolean) }))
          : undefined;
        const kind = media ? 'media' : loc ? 'location' : shared ? 'contacts' : 'text';
        messages.push({
          ...who,
          form: flow ? parseFormReply(flow.response_json) : undefined,
          kind, body: loc ? `📍 ${loc.name || loc.address || 'Location'}` : shared ? `👤 ${shared.map((c: any) => c.name || 'Contact').join(', ')}`
            : body || (media || flow ? '' : `[unsupported ${m.type} message]`),
          mediaId: media?.id, mime: media?.mime_type, fileName: media?.filename, mediaType: media ? m.type : undefined, voice: media && m.type === 'audio' ? !!media.voice : undefined,
          location: loc ? { lat: Number(loc.latitude), lng: Number(loc.longitude), name: String(loc.name ?? ''), address: String(loc.address ?? '') } : undefined,
          contacts: shared, replyTo: m.context?.id ? String(m.context.id) : undefined,
          referral: m.referral ? { source: m.referral.source_type ?? 'ad', headline: m.referral.headline ?? '', clickId: m.referral.ctwa_clid } : undefined,
        });
      }
      for (const s of v?.statuses ?? []) {
        if (s.type === 'call') callStatuses.push({ externalId: s.id, status: s.status });
        else statuses.push({ externalId: s.id, status: s.status, error: s.errors?.[0]?.title });
      }
      for (const c of v?.calls ?? []) {
        const bsuid: string | undefined = c.direction === 'BUSINESS_INITIATED' ? c.to_user_id : c.from_user_id;
        const who = c.direction === 'BUSINESS_INITIATED' ? c.to : c.from;
        const p = profile(who, bsuid);
        calls.push({
          phoneNumberId, externalId: c.id, event: c.event, direction: c.direction, from: c.from ? `+${c.from}` : '', bsuid, username: p.username || undefined, to: c.to ? `+${c.to}` : '',
          name: p.name, sdp: c.session?.sdp, status: c.status,
        });
      }
    }
  }
  return { messages, statuses, calls, callStatuses, templates };
}

function parseFormReply(json: unknown): Record<string, unknown> {
  try {
    const { flow_token: _token, ...answers } = JSON.parse(String(json));
    return answers;
  } catch {
    return {};
  }
}

/** One endpoint drives the whole call lifecycle. The action field picks the step. */
export const callAction = (cfg: WhatsAppConfig, body: Record<string, unknown>) =>
  postJson(cfg, `${cfg.phoneNumberId}/calls`, { messaging_product: 'whatsapp', ...body });

export class MediaTooLarge extends Error {}

/** Meta's two-step download. The size is checked up front and again while streaming, so a huge file is never held in memory. */
export async function downloadMedia(cfg: WhatsAppConfig, mediaId: string, limit = MAX_INBOUND): Promise<Buffer> {
  const meta = await call(cfg, mediaId);
  if (Number(meta.file_size) > limit) throw new MediaTooLarge('File is too large');
  const res = await fetch(meta.url, { headers: { authorization: `Bearer ${cfg.accessToken}` }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`Media download failed: ${res.status}`);
  const reader = res.body?.getReader();
  if (!reader) return Buffer.from(await res.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) { await reader.cancel(); throw new MediaTooLarge('File is too large'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Pages are followed only on graph.facebook.com (callUrl enforces it), and never more than this many, so a bad link can't loop forever. */
const MAX_TEMPLATE_PAGES = 50;

export async function fetchTemplates(cfg: WhatsAppConfig): Promise<any[]> {
  const all: any[] = [];
  let url: string | undefined = graph(`${cfg.wabaId}/message_templates?limit=200&fields=name,status,category,language,components,id,quality_score`);
  for (let page = 0; url && page < MAX_TEMPLATE_PAGES; page++) {
    const res: any = await callUrl(cfg, url);
    all.push(...(res.data ?? []));
    url = res.paging?.next;
  }
  return all;
}

/** Meta's resumable upload: open an upload session, send the bytes, get back the handle a template example needs. */
export async function uploadSample(cfg: WhatsAppConfig, file: { path: string; mime: string; name: string }): Promise<string> {
  if (!cfg.appId) throw new WhatsAppError('Add the Meta app id to this channel first');
  const bytes = await readFile(file.path);
  const q = new URLSearchParams({ file_length: String(bytes.length), file_type: file.mime, file_name: file.name });
  const session = await call(cfg, `${cfg.appId}/uploads?${q}`, { method: 'POST' });
  const done = await call(cfg, String(session.id), { method: 'POST', headers: { authorization: `OAuth ${cfg.accessToken}`, file_offset: '0' }, body: new Uint8Array(bytes) });
  return done.h;
}

export const submitTemplate = (cfg: WhatsAppConfig, t: { name: string; language: string; category: string; components: unknown[]; named?: boolean }) =>
  postJson(cfg, `${cfg.wabaId}/message_templates`, { name: t.name, language: t.language, category: t.category, ...(t.named ? { parameter_format: 'NAMED' } : {}), components: t.components });

// --- Used by the connection health page ---

export const graphGet = (cfg: WhatsAppConfig, path: string) => call(cfg, path);

/** Meta's token inspector. The caller is the app (its id and secret) when we have them, otherwise the token itself. */
export function debugToken(cfg: WhatsAppConfig) {
  const caller = cfg.appId && cfg.appSecret ? `${cfg.appId}|${cfg.appSecret}` : cfg.accessToken;
  return call(cfg, `debug_token?${new URLSearchParams({ input_token: cfg.accessToken })}`, { headers: { authorization: `Bearer ${caller}` } });
}

export const subscribeApp = (cfg: WhatsAppConfig) => postJson(cfg, `${cfg.wabaId}/subscribed_apps`, {});
