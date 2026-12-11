import type { FastifyInstance } from 'fastify';
import { get } from './db.ts';
import { lastTick } from './scheduler.ts';

/** For load balancers and Docker. The body never says why, because it is open to the world. */
export function registerHealthRoutes(app: FastifyInstance) {
  app.get('/health/live', () => ({ ok: true }));
  app.get('/health/ready', (_req, reply) => {
    let ready = false;
    try {
      get('SELECT 1');
      ready = Date.now() - lastTick() < 60_000; // the scheduler runs every 2 seconds, so a minute of silence means it is stuck
    } catch { /* a closed or broken database is simply not ready */ }
    return reply.status(ready ? 200 : 503).send({ ok: ready });
  });
}
