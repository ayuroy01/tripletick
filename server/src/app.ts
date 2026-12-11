import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { onInbound } from './bots.ts';
import { setSimulatorStatusHandler } from './channels/simulator.ts';
import { applyStatus, setInboundHook } from './messaging.ts';
import { registerCallRoutes } from './calls.ts';
import { registerConnectorRoutes } from './connectors.ts';
import { registerPushRoutes, startPush } from './push.ts';
import { config } from './config.ts';
import { registerHealthRoutes } from './health.ts';
import { registerRoutes } from './routes.ts';
import { startThrottleSweeper } from './throttle.ts';
import { registerWebhookRoutes } from './webhooks.ts';

const here = dirname(fileURLToPath(import.meta.url));

/** Connects the layers that can't import each other, then builds the HTTP server. */
export async function createApp(opts: { logger?: boolean; trustProxy?: boolean | number | string } = {}) {
  setInboundHook(onInbound);
  setSimulatorStatusHandler((id, status) => applyStatus(id, status));

  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 12 * 1024 * 1024, trustProxy: (opts.trustProxy ?? config.trustProxy) as boolean });

  // Webhook signatures are computed over the exact bytes, so keep them.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    (req as any).rawBody = body;
    if (!body.length) return done(null, {});
    try {
      done(null, JSON.parse(body.toString('utf8')));
    } catch {
      done(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
    }
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
    // frame-ancestors is what lets the embedded inbox sit inside a CRM. It is closed unless TT_EMBED_ORIGINS names who may frame it.
    reply.header('content-security-policy', [
      "default-src 'self'", "img-src 'self' data: blob:", "font-src 'self' data:", "media-src 'self' blob:", "style-src 'self' 'unsafe-inline'", "connect-src 'self'",
      "object-src 'none'", "base-uri 'self'", `frame-ancestors ${process.env.TT_EMBED_ORIGINS?.trim() || "'self'"}`,
    ].join('; '));
    if (config.publicUrl.startsWith('https')) reply.header('strict-transport-security', 'max-age=31536000');
  });

  startThrottleSweeper();
  registerHealthRoutes(app);
  registerRoutes(app);
  registerWebhookRoutes(app);
  registerCallRoutes(app);
  registerConnectorRoutes(app);
  registerPushRoutes(app);
  startPush();

  const dist = resolve(here, '../../web/dist');
  if (existsSync(dist)) await app.register(fastifyStatic, { root: dist });
  return app;
}
