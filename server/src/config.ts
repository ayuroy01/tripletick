import { resolve } from 'node:path';

const dataDir = resolve(process.env.TT_DATA_DIR || './data');

/** Fastify's trustProxy: off, on, a number of proxy hops, or a list of proxy addresses. */
export function parseTrustProxy(v: string | undefined): boolean | number | string {
  const s = (v ?? '').trim();
  if (!s || s === 'false' || s === '0') return false;
  if (s === 'true') return true;
  return /^\d+$/.test(s) ? Number(s) : s;
}

export const config = {
  /** Behind a reverse proxy, set TT_TRUST_PROXY so each visitor has their own address. Off by default, because a spoofed header would otherwise dodge every limit. */
  trustProxy: parseTrustProxy(process.env.TT_TRUST_PROXY),
  port: Number(process.env.PORT || 4310),
  host: process.env.TT_HOST || '127.0.0.1',
  dataDir,
  dbPath: resolve(dataDir, 'tripletick.db'),
  mediaDir: resolve(dataDir, 'media'),
  publicUrl: process.env.TT_PUBLIC_URL || '',
  demo: process.env.TT_DEMO === '1',
  aiModel: process.env.TT_AI_MODEL || 'claude-opus-5-5',
  graphVersion: process.env.TT_GRAPH_VERSION || 'v26.0',
};
