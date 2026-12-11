import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';
import { get } from './db.ts';

let generated: string | undefined;

/** The code that proves you control the server's log, so a stranger who finds a fresh install can't claim it. */
export const getSetupCode = () => process.env.TT_SETUP_CODE || (generated ??= randomBytes(9).toString('base64url'));

export const setupCodeRequired = () => !config.demo && !get('SELECT 1 FROM users LIMIT 1');

export function setupCodeMatches(given: unknown): boolean {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return typeof given === 'string' && timingSafeEqual(digest(given.trim()), digest(getSetupCode()));
}

export function announceSetupCode() {
  if (!setupCodeRequired()) return;
  console.log(`\n  First run: open the app and create the admin account.\n  Setup code: ${getSetupCode()}\n  (Anyone who can reach this server could otherwise claim it. Set TT_SETUP_CODE to choose your own.)\n`);
}
