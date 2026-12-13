import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { acquireDesktopLock, acquireHostLock } from '../packages/p0-host/src/lock.ts';
import { enableIdleCompaction, openSqliteDatabase } from '../packages/platform/src/sqlite.ts';

async function workspace(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cn-startup-maintenance-'));
  t.after(async () => {
    const root = await fs.realpath(dir);
    assert.equal(path.dirname(root), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('cn-startup-maintenance-'));
    await fs.rm(root, { recursive: true, maxRetries: 3 });
  });
  return dir;
}

const free = (db: DatabaseSync) => Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count);
const mode = (db: DatabaseSync) => db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum;
function legacyFile(file: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA page_size=512; PRAGMA auto_vacuum=NONE;
      CREATE TABLE items(id INTEGER PRIMARY KEY, body BLOB);
      INSERT INTO items VALUES (1,zeroblob(10485760)),(2,'preserve');
      DELETE FROM items WHERE id=1;`);
    assert.ok(free(db) >= 16384);
    return free(db);
  } finally { db.close(); }
}

test('desktop retries only a transient Windows ownership conflict and never removes a live lock',
  {skip: process.platform !== 'win32'}, async t => {
    const dir = await workspace(t);
    const held = await acquireHostLock(dir);
    try {
      await assert.rejects(acquireDesktopLock(dir), { code: 'BUSY' });
      await assert.rejects(acquireHostLock(dir), { code: 'BUSY' });
      const opening = acquireDesktopLock(dir);
      await pause(160);
      await held.close();
      const next = await opening;
      await next.close();
    } finally { await held.close(); }
    await fs.writeFile(path.join(dir, 'host.lock'), 'left over after an interrupted process');
    const recovered = await acquireDesktopLock(dir);
    await recovered.close();
  });

test('large legacy store opens as-is, waits for idle and converts off the main connection', async t => {
  const file = path.join(await workspace(t), 'legacy.sqlite');
  const original = legacyFile(file);
  const db = openSqliteDatabase(file, { profile: 'catalogue', walCheckpointIntervalMs: 35 });
  let idle = false;
  const stop = enableIdleCompaction(db, () => idle);
  try {
    assert.equal(mode(db), 0);
    assert.equal(free(db), original);
    const exec = t.mock.method(db, 'exec');
    await pause(135);
    assert.equal(free(db), original);
    db.exec('BEGIN');
    idle = true;
    await pause(135);
    assert.equal(free(db), original);
    db.exec('COMMIT');
    const deadline = performance.now() + 5000;
    while (free(db) === original && performance.now() < deadline) await pause(25);
    assert.equal(db.prepare('SELECT body FROM items WHERE id=2').get()?.body, 'preserve');
    assert.equal(free(db), 0);
    assert.equal(mode(db), 2);
    assert.equal(exec.mock.calls.some(call => /\bVACUUM\s*;/i.test(String(call.arguments[0]))), false);
    assert.equal(db.prepare('PRAGMA quick_check').get()?.quick_check, 'ok');
  } finally { await stop(); db.close(); }
});

test('new ledger uses incremental reclaim, transaction and close cancel periodic work', async t => {
  const file = path.join(await workspace(t), 'ledger.sqlite');
  const db = openSqliteDatabase(file, { profile: 'ledger', walCheckpointIntervalMs: 40 });
  try {
    assert.equal(mode(db), 2);
    db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, body BLOB); INSERT INTO items VALUES(1,zeroblob(20000000)),(2,42); DELETE FROM items WHERE id=1;');
    const pages = free(db);
    assert.ok(pages >= 4096);
    db.exec('BEGIN');
    await pause(120);
    assert.equal(free(db), pages);
    db.exec('COMMIT');
    const deadline = performance.now() + 3000;
    while (free(db) >= pages && performance.now() < deadline) await pause(25);
    assert.ok(free(db) < pages);
    assert.equal(db.prepare('SELECT body FROM items WHERE id=2').get()?.body, 42);
  } finally { db.close(); }
});

test('conversion opt-out, checkpoint opt-out and early close leave old file data intact', async t => {
  const file = path.join(await workspace(t), 'old.sqlite');
  const pages = legacyFile(file);
  for (const options of [{walCheckpointIntervalMs: 0}, {skipStartupCompaction:true,walCheckpointIntervalMs:20}, {walCheckpointIntervalMs:500}]) {
    const db = openSqliteDatabase(file, options);
    const stop = enableIdleCompaction(db, () => true);
    try { await pause(95); assert.equal(mode(db), 0); assert.equal(free(db), pages); }
    finally { await stop(); db.close(); }
  }
});
