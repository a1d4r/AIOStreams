import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Load the core entry point first; the modules import each other.
import '../index.js';
import { settingsStore } from '../config/index.js';
import { closeDb, getDb, initDb } from '../db/db.js';
import { sql } from '../db/sql.js';
import { logRingBuffer } from '../logging/ring-buffer.js';
import { SQLCacheBackend } from './cache-adapter.js';

const url = (config: string) => `https://addon.example/${config}/stream.json`;

describe('SQLCacheBackend, keys that are an addon URL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aio-db-'));
  before(async () => {
    await initDb(`sqlite://${join(dir, 'db.sqlite')}`);
    await settingsStore.initialise();
  });
  after(async () => {
    await closeDb();
    rmSync(dir, { recursive: true });
  });

  test('two configs of one addon are two entries', async () => {
    const cache = new SQLCacheBackend<string, string>('t:', 10);
    await cache.set(url('KEY_A'), 'a', 60, true);
    await cache.set(url('KEY_B'), 'b', 60, true);
    assert.equal(await cache.get(url('KEY_A')), 'a');
    assert.equal(await cache.get(url('KEY_B')), 'b');
  });

  test('a failed read logs only the host', async () => {
    const cache = new SQLCacheBackend<string, string>('t:', 10);
    await cache.set(url('KEY_C'), 'c', 60, true);
    await getDb().exec(sql`UPDATE cache SET value = '{'`);
    const lines: string[] = [];
    const push = logRingBuffer.push.bind(logRingBuffer);
    logRingBuffer.push = (line: string) => {
      lines.push(line);
      return push(line);
    };
    try {
      assert.equal(await cache.get(url('KEY_C')), undefined);
      await new Promise((r) => setImmediate(r));
    } finally {
      logRingBuffer.push = push;
    }
    assert.match(lines.join(), /Error getting key https:\/\/addon\.example\/…/);
    assert.doesNotMatch(lines.join(), /KEY_C/);
  });
});
