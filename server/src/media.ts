import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.ts';
import { run } from './db.ts';

/** File types we accept from the team, by declared type. */
export const UPLOAD_TYPES: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'application/pdf': 'pdf',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'video/mp4': 'mp4',
};
/** Declared types we can name when a customer sends a file. Anything else is kept as .bin. */
const DECLARED: Record<string, string> = {
  ...UPLOAD_TYPES, 'audio/opus': 'ogg', 'audio/aac': 'aac', 'audio/amr': 'amr', 'video/3gpp': 'mp4', 'image/gif': 'gif',
};

const MIME_OF: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf',
  ogg: 'audio/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', amr: 'audio/amr', mp4: 'video/mp4',
};
/** Only these are shown by the browser itself. Everything else downloads. */
const INLINE = new Set(['png', 'jpg', 'webp', 'ogg', 'mp3', 'm4a', 'aac', 'amr', 'mp4']);

export const baseMime = (mime: unknown) => String(mime ?? '').split(';')[0].trim().toLowerCase();
export const uploadExt = (mime: unknown) => UPLOAD_TYPES[baseMime(mime)];
export const declaredExt = (mime: unknown) => DECLARED[baseMime(mime)];
export const canonicalMime = (ext: string) => MIME_OF[ext] ?? 'application/octet-stream';
export const isInline = (ext: string) => INLINE.has(ext);
export const mimeOfExt = (ext: string) => (INLINE.has(ext) ? MIME_OF[ext] : 'application/octet-stream');
/** m4a and mp4 are the same container, so a voice recording may be declared either way. */
const family = (ext: string) => (ext === 'm4a' ? 'mp4' : ext);
export const sameKind = (a: string, b: string) => family(a) === family(b);

export const MAX_UPLOAD = { image: 8 * 1024 * 1024, audioVideo: 16 * 1024 * 1024, document: 25 * 1024 * 1024 };
export const MAX_INBOUND = 100 * 1024 * 1024;

/** Reads the type from the first bytes. The declared type is never trusted. */
export function detectMedia(b: Buffer): { ext: string; mime: string } | null {
  const is = (ext: string) => ({ ext, mime: MIME_OF[ext] });
  const at = (off: number, s: string) => b.length >= off + s.length && b.subarray(off, off + s.length).toString('latin1') === s;
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return is('png');
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return is('jpg');
  if (at(0, 'RIFF') && at(8, 'WEBP')) return is('webp');
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) return is('gif');
  if (at(0, '%PDF-')) return is('pdf');
  if (at(0, 'OggS')) return is('ogg');
  if (at(4, 'ftyp')) return is(at(8, 'M4A ') ? 'm4a' : 'mp4');
  if (at(0, '#!AMR')) return is('amr');
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return is('aac'); // ADTS frame
  if (at(0, 'ID3') || (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return is('mp3');
  return null;
}

/** The extension to store an inbound file under: its real type if it matches what was declared, else .bin. */
export function inboundExt(buf: Buffer, declaredMime: unknown): string {
  const det = detectMedia(buf);
  const declared = declaredExt(declaredMime);
  return det && declared && sameKind(det.ext, declared) ? (family(det.ext) === 'mp4' ? declared : det.ext) : 'bin';
}

export function saveMedia(buf: Buffer, ext: string, meta: { mime?: string; name?: string; userId?: number } = {}) {
  mkdirSync(config.mediaDir, { recursive: true });
  const file = `${randomUUID()}.${ext}`;
  writeFileSync(join(config.mediaDir, file), buf);
  run('INSERT INTO media(file, mime, name, size, user_id, created_at) VALUES(?, ?, ?, ?, ?, ?)', file, meta.mime ?? mimeOfExt(ext), meta.name ?? file, buf.length, meta.userId ?? null, Date.now());
  return file;
}

/** One HTTP Range header, resolved against the file size. Null when it is malformed or out of bounds. */
export function parseRange(header: string, size: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start: number, end: number;
  if (!m[1]) { start = Math.max(0, size - Number(m[2])); end = size - 1; } else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
  return start > end || start >= size ? null : { start, end };
}
