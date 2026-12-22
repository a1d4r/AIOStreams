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
import { flushAnalyticsNow, runRollup, sampleConfigFeatures } from './index.js';

const sample = (uuid: string, proxy?: object) =>
  sampleConfigFeatures({
    uuid,
    serviceIds: ['realdebrid'],
    formatterId: 'custom',
    presetTypes: ['comet'],
    proxy,
  });

describe('sampleConfigFeatures, configs with a proxy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aio-db-'));
  before(async () => {
    await initDb(`sqlite://${join(dir, 'db.sqlite')}`);
    await settingsStore.initialise();
  });
  after(async () => {
    await closeDb();
    rmSync(dir, { recursive: true });
  });

  test('counted once a day without the per-user analytics, the rest is not', async () => {
    sample('none');
    sample('empty', {});
    sample('off', { id: 'mediaflow', enabled: false, publicIp: '192.0.2.1' });
    sample('own', { id: 'mediaflow', enabled: true, url: 'https://p.example' });
    sample('own', { id: 'mediaflow', enabled: true, url: 'https://p.example' });
    sample('says', { id: 'stremthru', enabled: true, publicIp: '192.0.2.1' });
    await flushAnalyticsNow();
    await runRollup();
    const rows = await getDb().query<{ dimension: string; key: string }>(
      sql`SELECT dimension, key, count FROM analytics_daily
          WHERE dimension LIKE 'feature:%' ORDER BY key`
    );
    assert.deepEqual(
      rows.map((r) => ({ ...r })),
      [
        { dimension: 'feature:proxy', key: 'mediaflow:asked', count: 1 },
        { dimension: 'feature:proxy', key: 'stremthru:stated', count: 1 },
      ]
    );
  });
});
