import { fail } from './http.ts';

/** Counts failures per key inside a window. Entries expire on their own and are swept so the map can't grow forever. */
class Counter {
  private hits = new Map<string, { n: number; until: number }>();
  limit: number;
  windowMs: number;
  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }
  blocked(key: string, now = Date.now()) {
    const h = this.hits.get(key);
    return !!h && h.until > now && h.n >= this.limit;
  }
  hit(key: string, now = Date.now()) {
    const h = this.hits.get(key);
    this.hits.set(key, h && h.until > now ? { n: h.n + 1, until: h.until } : { n: 1, until: now + this.windowMs });
  }
  clear(key: string) { this.hits.delete(key); }
  sweep(now: number) {
    let n = 0;
    for (const [k, h] of this.hits) if (h.until <= now) { this.hits.delete(k); n++; }
    return n;
  }
}

const MIN = 60e3;
const byPair = new Counter(8, 5 * MIN); // one person guessing one account
const byIp = new Counter(30, 15 * MIN); // one address trying many accounts
const byEmail = new Counter(20, 15 * MIN); // many addresses trying one account
const bySetup = new Counter(8, 15 * MIN);

const TOO_MANY = 'Too many attempts. Try again in a few minutes.';
const pair = (ip: string, email: string) => `${ip}:${email.toLowerCase()}`;

export function checkLogin(ip: string, email: string) {
  if (byPair.blocked(pair(ip, email)) || byIp.blocked(ip) || byEmail.blocked(email.toLowerCase())) fail(429, TOO_MANY);
}
export function loginFailed(ip: string, email: string) {
  byPair.hit(pair(ip, email));
  byIp.hit(ip);
  byEmail.hit(email.toLowerCase());
}
/** A good login forgets that pair's failures only. The address and account counts keep running. */
export const loginSucceeded = (ip: string, email: string) => byPair.clear(pair(ip, email));

export const checkSetup = (ip: string) => { if (bySetup.blocked(ip)) fail(429, TOO_MANY); };
export const setupFailed = (ip: string) => bySetup.hit(ip);

export function sweepThrottles(now = Date.now()) {
  return [byPair, byIp, byEmail, bySetup].reduce((n, c) => n + c.sweep(now), 0);
}

let sweeper: NodeJS.Timeout | undefined;
export function startThrottleSweeper() {
  sweeper ??= setInterval(() => sweepThrottles(), 3600e3);
  sweeper.unref();
}
