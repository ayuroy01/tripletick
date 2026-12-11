import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';

interface Paths { dbPath: string; mediaDir: string }
const live: Paths = { dbPath: config.dbPath, mediaDir: config.mediaDir };

const countFiles = (dir: string): number =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? countFiles(join(dir, e.name)) : 1), 0) : 0;

/**
 * Copies the database and the media folder into `folder`. Safe while the app is running: VACUUM INTO reads
 * a consistent snapshot. The encryption key is deliberately not copied, so a stolen backup can't read saved tokens.
 */
export function backupTo(folder: string, paths: Paths = live) {
  const target = join(folder, 'tripletick.db');
  if (existsSync(target)) throw new Error(`${target} already exists. Pick an empty folder.`);
  mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(paths.dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
  if (existsSync(paths.mediaDir)) cpSync(paths.mediaDir, join(folder, 'media'), { recursive: true });
  return { database: target, mediaFiles: countFiles(join(folder, 'media')) };
}

/** Puts a backup into an empty data folder. It never overwrites an existing database. */
export function restoreFrom(folder: string, paths: Paths = live) {
  const source = join(folder, 'tripletick.db');
  if (!existsSync(source)) throw new Error(`${source} not found. Is that a Triple Tick backup folder?`);
  if (['', '-wal', '-shm'].some((ext) => existsSync(paths.dbPath + ext))) {
    throw new Error(`${dirname(paths.dbPath)} already has a database. Restore into an empty data folder (set TT_DATA_DIR) so nothing is overwritten.`);
  }
  mkdirSync(dirname(paths.dbPath), { recursive: true });
  copyFileSync(source, paths.dbPath);
  if (existsSync(join(folder, 'media'))) cpSync(join(folder, 'media'), paths.mediaDir, { recursive: true, force: false });
  return { database: paths.dbPath, mediaFiles: countFiles(paths.mediaDir) };
}

// `npm run backup -- <folder>` and `npm run restore -- <folder>`
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, folder] = process.argv.slice(2);
  if ((command !== 'backup' && command !== 'restore') || !folder) {
    console.error('Usage: npm run backup -- <folder>   or   npm run restore -- <folder>');
    process.exit(2);
  }
  try {
    if (command === 'backup') {
      const r = backupTo(resolve(folder));
      console.log(`Backed up the database and ${r.mediaFiles} media files to ${resolve(folder)}.`);
      console.log('The encryption key (secret.key, or TT_SECRET_KEY) is NOT included. Keep it somewhere else: without it, saved WhatsApp tokens and signing secrets can\'t be read after a restore.');
    } else {
      const r = restoreFrom(resolve(folder));
      console.log(`Restored the database and ${r.mediaFiles} media files into ${config.dataDir}.`);
      console.log('Put the same encryption key back (TT_SECRET_KEY, or secret.key in the data folder) before starting the app.');
    }
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
