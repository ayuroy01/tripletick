// Task 07: safe to deploy.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';

process.env.TT_SECRET_KEY = 'test-key';
const { createApp } = await import('../src/app.ts');
const { config, parseTrustProxy } = await import('../src/config.ts');
const { all, closeDb, get, insert, openDb, run } = await import('../src/db.ts');
const { getSetupCode } = await import('../src/setup.ts');
const { noteTick } = await import('../src/scheduler.ts');
const { sweepThrottles } = await import('../src/throttle.ts');
const { backupTo, restoreFrom } = await import('../src/backup.ts');
const { receiveInbound } = await import('../src/messaging.ts');
const { saveMedia } = await import('../src/media.ts');
const { seedDemo } = await import('../src/seed.ts');

let app: Awaited<ReturnType<typeof createApp>>;
const setupBody = (extra: object = {}) => ({ name: 'Owner', email: 'owner@example.com', password: 'a-long-password', ...extra });
const post = async (url: string, payload: object, remoteAddress = '10.0.0.1', headers: Record<string, string> = {}) => await app.inject({ method: 'POST', url, payload, remoteAddress, headers });
const login = (email: string, password: string, ip: string) => post('/api/auth/login', { email, password }, ip);

describe('first-run claim', () => {
  beforeEach(async () => {
    openDb(':memory:');
    app = await createApp();
  });

  it('asks for the code on the setup screen', async () => {
    const s = (await app.inject({ method: 'GET', url: '/api/auth/state' })).json();
    assert.equal(s.needsSetup, true);
    assert.equal(s.needsCode, true);
  });

  it('refuses setup without the code or with a wrong one', async () => {
    assert.equal((await post('/api/auth/setup', setupBody())).statusCode, 403);
    assert.equal((await post('/api/auth/setup', setupBody({ setupCode: 'nope' }))).statusCode, 403);
    assert.equal(get('SELECT 1 FROM users'), undefined);
  });

  it('throttles guesses', async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await post('/api/auth/setup', setupBody({ setupCode: `guess${i}` }), '10.9.9.9')).statusCode;
    assert.equal(last, 429);
    // Even the right code is refused from a throttled address.
    assert.equal((await post('/api/auth/setup', setupBody({ setupCode: getSetupCode() }), '10.9.9.9')).statusCode, 429);
  });

  it('accepts the right code, and only adds a practice phone when asked', async () => {
    const res = await post('/api/auth/setup', setupBody({ setupCode: getSetupCode() }), '10.0.0.2');
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(all("SELECT 1 FROM channels WHERE type = 'simulator'").length, 0);
    assert.equal((await post('/api/auth/setup', setupBody({ setupCode: getSetupCode() }))).statusCode, 409);
  });

  it('adds a practice phone when ticked', async () => {
    await post('/api/auth/setup', setupBody({ setupCode: getSetupCode(), practicePhone: true }), '10.0.0.3');
    assert.equal(all("SELECT 1 FROM channels WHERE type = 'simulator'").length, 1);
  });

  it('lets TT_SETUP_CODE choose the code', async () => {
    process.env.TT_SETUP_CODE = 'my-own-code';
    try {
      assert.equal(getSetupCode(), 'my-own-code');
      assert.equal((await post('/api/auth/setup', setupBody({ setupCode: 'my-own-code' }), '10.0.0.4')).statusCode, 200);
    } finally { delete process.env.TT_SETUP_CODE; }
  });
});

describe('login throttle', () => {
  beforeEach(async () => {
    openDb(':memory:');
    seedDemo();
    app = await createApp();
  });

  it('blocks one address after 30 failures across different emails', async () => {
    let last = 0;
    for (let i = 0; i < 32; i++) last = (await login(`person${i}@example.com`, 'wrong', '10.1.1.1')).statusCode;
    assert.equal(last, 429);
    assert.equal((await login('demo@tripletick.local', 'tripletick', '10.1.1.1')).statusCode, 429, 'even a right password from that address');
    assert.equal((await login('demo@tripletick.local', 'tripletick', '10.1.1.2')).statusCode, 200, 'other addresses are unaffected');
  });

  it('blocks one email after 20 failures from different addresses', async () => {
    let last = 0;
    for (let i = 0; i < 22; i++) last = (await login('victim@example.com', 'wrong', `10.2.2.${i + 1}`)).statusCode;
    assert.equal(last, 429);
  });

  it('forgets expired entries when swept', () => {
    sweepThrottles(Date.now() + 24 * 3600e3);
    assert.equal(sweepThrottles(Date.now() + 24 * 3600e3), 0);
  });

  it('only counts an address as the visitor when told to trust the proxy', async () => {
    const trusting = await createApp({ trustProxy: true });
    const plain = await createApp({ trustProxy: false });
    const hit = (a: typeof app, forwarded: string) => a.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'proxy@example.com', password: 'x' }, remoteAddress: '172.16.0.9', headers: { 'x-forwarded-for': forwarded } });
    for (let i = 0; i < 8; i++) await hit(trusting, '203.0.113.5');
    assert.equal((await hit(trusting, '203.0.113.5')).statusCode, 429);
    assert.equal((await hit(trusting, '203.0.113.99')).statusCode, 401, 'a different visitor behind the proxy');
    for (let i = 0; i < 8; i++) await hit(plain, `198.51.100.${i}`);
    assert.equal((await hit(plain, '198.51.100.200')).statusCode, 429, 'without trust everyone shares the proxy address');
  });

  it('parses TT_TRUST_PROXY', () => {
    assert.equal(parseTrustProxy(undefined), false);
    assert.equal(parseTrustProxy(''), false);
    assert.equal(parseTrustProxy('1'), 1);
    assert.equal(parseTrustProxy('true'), true);
    assert.equal(parseTrustProxy('10.0.0.0/8, 172.16.0.0/12'), '10.0.0.0/8, 172.16.0.0/12');
  });
});

describe('health', () => {
  beforeEach(async () => {
    openDb(':memory:');
    seedDemo();
    app = await createApp();
  });

  it('is live and ready, with nothing in the body', async () => {
    noteTick();
    const live = await app.inject({ method: 'GET', url: '/health/live' });
    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(live.statusCode, 200);
    assert.equal(ready.statusCode, 200);
    assert.deepEqual(ready.json(), { ok: true });
  });

  it('is not ready when the scheduler has stalled', async () => {
    noteTick(Date.now() - 5 * 60e3);
    assert.equal((await app.inject({ method: 'GET', url: '/health/ready' })).statusCode, 503);
    assert.equal((await app.inject({ method: 'GET', url: '/health/live' })).statusCode, 200);
  });

  it('is not ready with a closed database, but still live', async () => {
    noteTick();
    closeDb();
    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(ready.statusCode, 503);
    assert.deepEqual(ready.json(), { ok: false });
    assert.equal((await app.inject({ method: 'GET', url: '/health/live' })).statusCode, 200);
  });
});

describe('headers', () => {
  beforeEach(async () => {
    openDb(':memory:');
    seedDemo();
    app = await createApp();
  });

  it('sets a content security policy that still lets the app frame itself by default', async () => {
    const h = (await app.inject({ method: 'GET', url: '/health/live' })).headers;
    const csp = String(h['content-security-policy']);
    for (const part of ["default-src 'self'", "img-src 'self' data: blob:", "font-src 'self' data:", "media-src 'self' blob:", "style-src 'self' 'unsafe-inline'", "connect-src 'self'", "object-src 'none'", "base-uri 'self'", "frame-ancestors 'self'"]) {
      assert.ok(csp.includes(part), part);
    }
    assert.equal(h['strict-transport-security'], undefined);
  });

  it('lets TT_EMBED_ORIGINS choose who may frame it, and adds HSTS behind https', async () => {
    process.env.TT_EMBED_ORIGINS = 'https://crm.example.com';
    const was = config.publicUrl;
    config.publicUrl = 'https://chat.example.com';
    try {
      const h = (await app.inject({ method: 'GET', url: '/health/live' })).headers;
      assert.ok(String(h['content-security-policy']).includes('frame-ancestors https://crm.example.com'));
      assert.match(String(h['strict-transport-security']), /max-age=\d+/);
    } finally { delete process.env.TT_EMBED_ORIGINS; config.publicUrl = was; }
  });
});

describe('simulator access', () => {
  beforeEach(async () => {
    openDb(':memory:');
    seedDemo();
    app = await createApp();
  });
  const cookie = async (email: string) => (await post('/api/auth/login', { email, password: 'tripletick' }, `10.3.3.${email.length}`)).headers['set-cookie'] as string;

  it('is for admins and managers when not in demo mode', async () => {
    const sim = get<any>("SELECT id FROM channels WHERE type = 'simulator'").id;
    const body = { channelId: sim, from: '+15550001', body: 'hi' };
    const as = async (email: string) => (await app.inject({ method: 'POST', url: '/api/simulator/inbound', payload: body, headers: { cookie: await cookie(email) } })).statusCode;
    assert.equal(await as('noor@tripletick.local'), 403);
    assert.equal(await as('demo@tripletick.local'), 200);
    run("UPDATE users SET role = 'manager' WHERE email = 'sky@tripletick.local'");
    assert.equal(await as('sky@tripletick.local'), 200);
  });
});

describe('backup and restore', () => {
  it('brings back a chat and a media file, never copies the key, and refuses to overwrite', () => {
    const base = mkdtempSync(join(tmpdir(), 'tt-backup-'));
    const live = { dbPath: join(base, 'live', 'tripletick.db'), mediaDir: join(base, 'live', 'media') };
    mkdirSync(live.mediaDir, { recursive: true });
    writeFileSync(join(base, 'live', 'secret.key'), 'SUPER SECRET');
    openDb(live.dbPath);
    seedDemo();
    const r = receiveInbound({ channelId: get<any>("SELECT id FROM channels WHERE type = 'simulator'").id, from: '+15550123', body: 'please keep this chat' });
    writeFileSync(join(live.mediaDir, 'pic.png'), 'pretend image');
    const out = join(base, 'backup');
    return r.then(() => {
      const result = backupTo(out, live);
      assert.ok(result.mediaFiles >= 1);
      assert.ok(!existsSync(join(out, 'secret.key')) && !readdirSync(out, { recursive: true }).some((f) => String(f).includes('secret')), 'the key is never copied');
      const dest = { dbPath: join(base, 'new', 'tripletick.db'), mediaDir: join(base, 'new', 'media') };
      restoreFrom(out, dest);
      openDb(dest.dbPath);
      assert.equal(get<any>("SELECT COUNT(*) n FROM messages WHERE body = 'please keep this chat'").n, 1);
      assert.equal(readFileSync(join(dest.mediaDir, 'pic.png'), 'utf8'), 'pretend image');
      assert.throws(() => restoreFrom(out, dest), /already has a database/);
    });
  });
});
