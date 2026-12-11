import { createApp } from './app.ts';
import { aiMode } from './ai.ts';
import { recoverBroadcasts } from './broadcasts.ts';
import { config } from './config.ts';
import { closeDb, openDb } from './db.ts';
import { closeLiveStreams } from './routes.ts';
import { startScheduler } from './scheduler.ts';
import { encryptStoredSecrets } from './secrets.ts';
import { seedDemo } from './seed.ts';
import { announceSetupCode } from './setup.ts';
import { drainWebhooks, recoverWebhooks } from './webhooks.ts';

openDb(config.dbPath);
encryptStoredSecrets();
if (config.demo) seedDemo();
recoverWebhooks();
recoverBroadcasts();

const app = await createApp();
await app.listen({ port: config.port, host: config.host });
const stopScheduler = startScheduler();
void drainWebhooks();

console.log(`
  ✓✓✓ Triple Tick is running at http://localhost:${config.port}
  AI: ${aiMode() === 'claude' ? `Claude (${config.aiModel})` : 'offline helpers (set ANTHROPIC_API_KEY to enable Claude)'}
${config.demo ? '  Demo login: demo@tripletick.local / tripletick\n' : ''}`);
announceSetupCode();

// A container stops with SIGTERM. Finish cleanly so a half-written change can't be left behind, and never hang past 10 seconds.
let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, shutting down`);
  setTimeout(() => { console.error('Shutdown took too long, forcing exit'); process.exit(1); }, 10_000).unref();
  try {
    stopScheduler();
    closeLiveStreams();
    await app.close();
    closeDb();
    process.exit(0);
  } catch (e) {
    console.error('Shutdown failed:', e);
    process.exit(1);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
