import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.ts';

export const MEDIA_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'application/pdf': 'pdf' };

export function saveMedia(buf: Buffer, ext: string) {
  mkdirSync(config.mediaDir, { recursive: true });
  const file = `${randomUUID()}.${ext}`;
  writeFileSync(join(config.mediaDir, file), buf);
  return file;
}
