import { get, parse, run } from './db.ts';
import { hasPhone } from './messaging.ts';

/** One of Meta's template components: a header, body, footer or the list of buttons. */
export type Component = { type: string; format?: string; text?: string; buttons?: any[]; example?: any; [k: string]: unknown };
/** Where a value goes: `body.1`, `body.order_id`, `header.1`, `button.0`. */
export type Place = string;
/** Where a value comes from: a contact field (with a fallback), or fixed text. `sample` is only used when submitting to Meta. */
export interface Mapping { field?: string; fallback?: string; value?: string; sample?: string }

interface TemplateRow {
  header: string; body: string; footer: string; buttons: string; variables: string;
  components: string; mapping: string; header_media: string | null;
}
interface ContactRow { name: string; phone: string; email: string; fields: string }

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
const keysOf = (text: unknown) => [...new Set([...String(text ?? '').matchAll(PLACEHOLDER)].map((m) => m[1]))];

/**
 * The template as Meta's component array. Templates synced from Meta already have one. Older templates
 * only have the plain columns, so one is made from them.
 */
export function componentsOf(t: Pick<TemplateRow, 'header' | 'body' | 'footer' | 'buttons' | 'components'>): Component[] {
  const stored = parse<Component[]>(t.components, []);
  if (stored.length) return stored;
  const out: Component[] = [];
  if (t.header) out.push({ type: 'HEADER', format: 'TEXT', text: t.header });
  out.push({ type: 'BODY', text: t.body });
  if (t.footer) out.push({ type: 'FOOTER', text: t.footer });
  const buttons = parse<string[]>(t.buttons, []);
  if (buttons.length) out.push({ type: 'BUTTONS', buttons: buttons.map((text) => ({ type: 'QUICK_REPLY', text })) });
  return out;
}

export interface PlaceholderInfo { place: Place; label: string; where: string }

/** Every value the template needs, in the order it appears. */
export function placeholdersOf(components: Component[]): PlaceholderInfo[] {
  const out: PlaceholderInfo[] = [];
  for (const c of components) {
    const type = c.type.toUpperCase();
    if (type === 'HEADER' && (c.format ?? 'TEXT') === 'TEXT') for (const k of keysOf(c.text)) out.push({ place: `header.${k}`, label: `{{${k}}}`, where: 'the header' });
    if (type === 'BODY') for (const k of keysOf(c.text)) out.push({ place: `body.${k}`, label: `{{${k}}}`, where: 'the message' });
    if (type === 'BUTTONS') {
      (c.buttons ?? []).forEach((b, i) => {
        const bt = String(b.type).toUpperCase();
        if (bt === 'URL' && keysOf(b.url).length) out.push({ place: `button.${i}`, label: `{{${keysOf(b.url)[0]}}}`, where: `the "${b.text}" button` });
        if (bt === 'COPY_CODE' || bt === 'OTP') out.push({ place: `button.${i}`, label: 'the code', where: `the "${b.text ?? 'copy code'}" button` });
      });
    }
  }
  return out;
}

const isNamed = (k: string) => !/^\d+$/.test(k);

/** What each place is mapped to. Older templates have only a list of field names, one per numbered body placeholder. */
export function mappingOf(t: Pick<TemplateRow, 'mapping' | 'variables'>): Record<Place, Mapping> {
  const m = parse<Record<Place, Mapping>>(t.mapping, {});
  if (Object.keys(m).length) return m;
  const legacy: Record<Place, Mapping> = {};
  parse<string[]>(t.variables, []).forEach((field, i) => {
    // These two always had a fallback, so an old template never sent an empty name.
    legacy[`body.${i + 1}`] = { field, ...(field === 'name' || field === 'first_name' ? { fallback: 'there' } : {}) };
  });
  return legacy;
}

/** One contact's value for a field name: a built-in, or one of their custom fields. */
export function fieldValue(c: ContactRow, field: string): string {
  if (field === 'name') return c.name;
  if (field === 'first_name') return c.name.split(' ')[0];
  if (field === 'phone') return hasPhone(c.phone) ? c.phone : '';
  if (field === 'email') return c.email;
  const v = parse<Record<string, unknown>>(c.fields, {})[field];
  return v == null ? '' : String(v);
}

function valueFor(m: Mapping | undefined, c: ContactRow): string {
  if (!m) return '';
  if (m.value !== undefined && m.value !== '') return m.value;
  const v = m.field ? fieldValue(c, m.field).trim() : '';
  return v || (m.fallback ?? '');
}

export interface MissingValue { place: Place; label: string; where: string }

export interface Built {
  /** The `components` array of the Cloud API template message. */
  components: any[];
  /** The message as the customer will read it, for the inbox. */
  text: string;
  header: string;
  /** Values that are empty with no fallback. A template with any of these must not be sent. */
  missing: MissingValue[];
  /** The header needs a picture, video or document that hasn't been chosen. */
  needsMedia: string | null;
}

/**
 * Fills a template in for one contact. `headerMediaId` is Meta's id for the header file, uploaded by the
 * caller. Nothing here sends anything, so the broadcast preview uses it too.
 */
export function buildTemplateComponents(t: TemplateRow, contact: ContactRow, opts: { headerMediaId?: string } = {}): Built {
  const components = componentsOf(t);
  const map = mappingOf(t);
  const missing: MissingValue[] = [];
  const values: Record<Place, string> = {};
  for (const p of placeholdersOf(components)) {
    // A one-time-code button repeats the code in the message body when it has no value of its own.
    const m = map[p.place] ?? (p.place.startsWith('button.') ? map['body.1'] : undefined);
    values[p.place] = valueFor(m, contact);
    if (!values[p.place]) missing.push(p);
  }
  const fill = (kind: string, text: string) => text.replace(PLACEHOLDER, (_, k) => values[`${kind}.${k}`] ?? '');
  const params = (kind: string, text: unknown) => keysOf(text).map((k) => ({ type: 'text', ...(isNamed(k) ? { parameter_name: k } : {}), text: values[`${kind}.${k}`] ?? '' }));

  const out: any[] = [];
  let text = '';
  let header = '';
  let needsMedia: string | null = null;
  for (const c of components) {
    const type = c.type.toUpperCase();
    if (type === 'HEADER') {
      const format = (c.format ?? 'TEXT').toUpperCase();
      if (format === 'TEXT') {
        header = fill('header', String(c.text ?? ''));
        if (keysOf(c.text).length) out.push({ type: 'header', parameters: params('header', c.text) });
      } else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(format)) {
        const kind = format.toLowerCase();
        if (!t.header_media) needsMedia = kind;
        else if (opts.headerMediaId) {
          const media: Record<string, unknown> = { id: opts.headerMediaId };
          if (kind === 'document') media.filename = t.header_media;
          out.push({ type: 'header', parameters: [{ type: kind, [kind]: media }] });
        }
      }
    } else if (type === 'BODY') {
      text = fill('body', String(c.text ?? ''));
      if (keysOf(c.text).length) out.push({ type: 'body', parameters: params('body', c.text) });
    } else if (type === 'BUTTONS') {
      (c.buttons ?? []).forEach((b, i) => {
        const bt = String(b.type).toUpperCase();
        if (bt === 'QUICK_REPLY') out.push({ type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload: String(b.text ?? '').slice(0, 256) }] });
        else if (bt === 'URL' && keysOf(b.url).length) out.push({ type: 'button', sub_type: 'url', index: String(i), parameters: [{ type: 'text', text: values[`button.${i}`] ?? '' }] });
        else if (bt === 'COPY_CODE') out.push({ type: 'button', sub_type: 'copy_code', index: String(i), parameters: [{ type: 'coupon_code', coupon_code: values[`button.${i}`] ?? '' }] });
        else if (bt === 'OTP') out.push({ type: 'button', sub_type: 'url', index: String(i), parameters: [{ type: 'text', text: values[`button.${i}`] ?? '' }] });
      });
    }
  }
  // Meta wants header, body, then buttons, in that order.
  const rank = (c: any) => ({ header: 0, body: 1, button: 2 } as Record<string, number>)[c.type] ?? 3;
  out.sort((a, b) => rank(a) - rank(b));
  return { components: out, text, header, missing, needsMedia };
}

/** The sentence an agent reads when a send is blocked. */
export function missingMessage(b: Pick<Built, 'missing' | 'needsMedia'>): string | null {
  if (b.needsMedia) return `This template has a${b.needsMedia === 'image' ? 'n' : ''} ${b.needsMedia} header. Pick the ${b.needsMedia} for it before sending.`;
  if (!b.missing.length) return null;
  const list = b.missing.map((m) => `${m.label} in ${m.where}`).join(', ');
  return `No value for ${list}. Fill the field on the contact, or set a fallback on the template.`;
}

// --- Header media ---

/** Meta keeps uploaded media for 30 days. Reuse an id for 20, so one never expires mid-send. */
const MEDIA_TTL = 20 * 86400e3;

export function cachedMediaId(file: string, channelId: number, now = Date.now()): string | undefined {
  return get<{ external_id: string }>('SELECT external_id FROM media_cache WHERE file = ? AND channel_id = ? AND expires_at > ?', file, channelId, now)?.external_id;
}
export function cacheMediaId(file: string, channelId: number, externalId: string, now = Date.now()) {
  run('INSERT OR REPLACE INTO media_cache(file, channel_id, external_id, expires_at) VALUES(?, ?, ?, ?)', file, channelId, externalId, now + MEDIA_TTL);
}

// --- Submitting to Meta ---

/** Example values Meta needs to review a template. They come from the sample the author typed, never a made-up word when one exists. */
export function submissionComponents(t: TemplateRow, opts: { headerHandle?: string } = {}) {
  const map = mappingOf(t);
  const sample = (place: Place, key: string) => {
    const m = map[place];
    return m?.sample || m?.value || m?.fallback || `sample ${key}`;
  };
  const named = placeholdersOf(componentsOf(t)).some((p) => !p.place.startsWith('button.') && isNamed(p.place.split('.')[1]));
  const components = componentsOf(t).map((c): any => {
    const type = c.type.toUpperCase();
    const { example: _drop, ...rest } = c;
    if (type === 'HEADER') {
      const format = (c.format ?? 'TEXT').toUpperCase();
      if (format === 'TEXT') {
        const keys = keysOf(c.text);
        if (!keys.length) return rest;
        return { ...rest, example: isNamed(keys[0]) ? { header_text_named_params: keys.map((k) => ({ param_name: k, example: sample(`header.${k}`, k) })) } : { header_text: [sample(`header.${keys[0]}`, keys[0])] } };
      }
      return opts.headerHandle ? { ...rest, example: { header_handle: [opts.headerHandle] } } : rest;
    }
    if (type === 'BODY') {
      const keys = keysOf(c.text);
      if (!keys.length) return rest;
      return { ...rest, example: keys.some(isNamed) ? { body_text_named_params: keys.map((k) => ({ param_name: k, example: sample(`body.${k}`, k) })) } : { body_text: [keys.map((k) => sample(`body.${k}`, k))] } };
    }
    if (type === 'BUTTONS') {
      return {
        ...rest,
        buttons: (c.buttons ?? []).map((b, i) => {
          const { example: _e, ...bare } = b;
          if (String(b.type).toUpperCase() === 'URL' && keysOf(b.url).length) return { ...bare, example: [String(b.url).replace(PLACEHOLDER, sample(`button.${i}`, 'value'))] };
          return b.example !== undefined && String(b.type).toUpperCase() === 'COPY_CODE' ? b : bare;
        }),
      };
    }
    return rest;
  });
  return { components, named };
}

/** The media header of a template, if it has one: what to upload as the sample. */
export function mediaHeaderFormat(t: Pick<TemplateRow, 'header' | 'body' | 'footer' | 'buttons' | 'components'>): string | null {
  const h = componentsOf(t).find((c) => c.type.toUpperCase() === 'HEADER');
  const f = (h?.format ?? 'TEXT').toUpperCase();
  return h && f !== 'TEXT' && f !== 'LOCATION' ? f : null;
}
