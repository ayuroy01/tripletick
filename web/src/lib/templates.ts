/** Helpers for the template form. The server has the authoritative copy of these rules (server/src/templates.ts). */

export interface Button { type: 'QUICK_REPLY' | 'URL' | 'PHONE_NUMBER'; text: string; url?: string; phone_number?: string }
export interface Draft {
  header: { format: 'NONE' | 'TEXT' | 'IMAGE' | 'VIDEO' | 'DOCUMENT'; text: string };
  body: string; footer: string; buttons: Button[];
}
export interface Mapping { field?: string; fallback?: string; value?: string; sample?: string }
export interface Placeholder { place: string; label: string; where: string }

export const BUILT_INS: [string, string][] = [['name', 'Full name'], ['first_name', 'First name'], ['phone', 'Phone number'], ['email', 'Email']];

const KEY = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
const keysOf = (s: unknown) => [...new Set([...String(s ?? '').matchAll(KEY)].map((m) => m[1]))];

/** Meta's component array for a draft. */
export function toComponents(d: Draft): any[] {
  const out: any[] = [];
  if (d.header.format === 'TEXT' && d.header.text.trim()) out.push({ type: 'HEADER', format: 'TEXT', text: d.header.text });
  else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(d.header.format)) out.push({ type: 'HEADER', format: d.header.format });
  out.push({ type: 'BODY', text: d.body });
  if (d.footer.trim()) out.push({ type: 'FOOTER', text: d.footer });
  const buttons = d.buttons.filter((b) => b.text.trim()).map((b) => (
    b.type === 'URL' ? { type: 'URL', text: b.text, url: b.url ?? '' } : b.type === 'PHONE_NUMBER' ? { type: 'PHONE_NUMBER', text: b.text, phone_number: b.phone_number ?? '' } : { type: 'QUICK_REPLY', text: b.text }
  ));
  if (buttons.length) out.push({ type: 'BUTTONS', buttons });
  return out;
}

/** Every value a template needs, in order. Matches the places the server uses in `mapping`. */
export function placeholders(components: any[]): Placeholder[] {
  const out: Placeholder[] = [];
  for (const c of components) {
    const type = String(c.type).toUpperCase();
    if (type === 'HEADER' && (c.format ?? 'TEXT') === 'TEXT') for (const k of keysOf(c.text)) out.push({ place: `header.${k}`, label: `{{${k}}}`, where: 'header' });
    if (type === 'BODY') for (const k of keysOf(c.text)) out.push({ place: `body.${k}`, label: `{{${k}}}`, where: 'message' });
    if (type === 'BUTTONS') {
      (c.buttons ?? []).forEach((b: any, i: number) => {
        if (String(b.type).toUpperCase() === 'URL' && keysOf(b.url).length) out.push({ place: `button.${i}`, label: `{{${keysOf(b.url)[0]}}}`, where: `“${b.text}” link` });
      });
    }
  }
  return out;
}

/** What to show in the preview for one value: the sample the author typed, else something readable. */
export function sampleFor(m: Mapping | undefined, label: string): string {
  return m?.sample || m?.value || m?.fallback || `[${label.replace(/[{}]/g, '')}]`;
}

export interface Preview { header: string; media: string | null; body: string; footer: string; buttons: string[] }
export function previewOf(components: any[], mapping: Record<string, Mapping>): Preview {
  const fill = (kind: string, text: unknown) => String(text ?? '').replace(KEY, (_, k) => sampleFor(mapping[`${kind}.${k}`], k));
  const p: Preview = { header: '', media: null, body: '', footer: '', buttons: [] };
  for (const c of components) {
    const type = String(c.type).toUpperCase();
    if (type === 'HEADER') {
      if ((c.format ?? 'TEXT') === 'TEXT') p.header = fill('header', c.text);
      else p.media = String(c.format).toLowerCase();
    }
    if (type === 'BODY') p.body = fill('body', c.text);
    if (type === 'FOOTER') p.footer = String(c.text ?? '');
    if (type === 'BUTTONS') p.buttons = (c.buttons ?? []).map((b: any) => String(b.text ?? 'Copy code'));
  }
  return p;
}

/** Draft fields back from a stored template, so an existing one can be opened in the form. */
export function draftOf(components: any[]): Draft {
  const header = components.find((c) => String(c.type).toUpperCase() === 'HEADER');
  const body = components.find((c) => String(c.type).toUpperCase() === 'BODY');
  const footer = components.find((c) => String(c.type).toUpperCase() === 'FOOTER');
  const buttons = components.find((c) => String(c.type).toUpperCase() === 'BUTTONS');
  return {
    header: header ? { format: (header.format ?? 'TEXT').toUpperCase(), text: header.text ?? '' } : { format: 'NONE', text: '' },
    body: body?.text ?? '', footer: footer?.text ?? '',
    buttons: (buttons?.buttons ?? []).filter((b: any) => ['QUICK_REPLY', 'URL', 'PHONE_NUMBER'].includes(String(b.type).toUpperCase())).map((b: any) => ({ type: String(b.type).toUpperCase(), text: b.text ?? '', url: b.url, phone_number: b.phone_number })),
  };
}
