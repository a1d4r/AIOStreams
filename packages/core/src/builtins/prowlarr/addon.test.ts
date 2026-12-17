import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import '../../index.js';
import { ProwlarrAddon } from './addon.js';
import type { UnprocessedTorrent } from '../../debrid/index.js';
import type { ProwlarrApiSearchItem } from './api.js';

const HASH = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

function item(
  infoHash: string,
  title: string,
  seeders?: number,
  ageHours = 10
): ProwlarrApiSearchItem {
  return { infoHash, title, seeders, ageHours, size: 1, indexer: title };
}

// Run the result mapping without a real search.
function mapResults(results: ProwlarrApiSearchItem[]) {
  const addon = Object.assign(Object.create(ProwlarrAddon.prototype), {
    getSearchMetadata: async () => ({}),
    performSearch: async () => results,
  }) as { _searchTorrents: (id: unknown) => Promise<UnprocessedTorrent[]> };
  return addon._searchTorrents({});
}

describe('ProwlarrAddon repeated hash', () => {
  it('keeps the whole copy with more seeders, in the first copy place', async () => {
    const torrents = await mapResults([
      item(HASH, 'Old copy', 1, 8000),
      item(OTHER, 'Other release', 5),
      item(HASH, 'Fresh copy', 31, 7000),
    ]);
    assert.deepEqual(
      torrents.map((t) => [t.hash, t.title, t.seeders, t.indexer, t.age]),
      [
        [HASH, 'Fresh copy', 31, 'Fresh copy', 7000],
        [OTHER, 'Other release', 5, 'Other release', 10],
      ]
    );
  });

  it('keeps the first copy when the repeat has fewer or equal seeders', async () => {
    const torrents = await mapResults([
      item(HASH, 'First', 11),
      item(HASH, 'Fewer', 6),
      item(HASH, 'Equal', 11),
    ]);
    assert.deepEqual(
      torrents.map((t) => [t.title, t.seeders]),
      [['First', 11]]
    );
  });

  it('keeps the first copy when either seeder count is unknown', async () => {
    const torrents = await mapResults([
      item(HASH, 'First'),
      item(HASH, 'Known', 40),
    ]);
    assert.deepEqual(
      torrents.map((t) => [t.title, t.seeders]),
      [['First', undefined]]
    );
  });
});

describe('ProwlarrAddon repeated hash, more copies', () => {
  it('keeps the most seeders over three copies, the earlier one on a tie', async () => {
    const torrents = await mapResults([
      item(HASH, 'First', 2),
      item(HASH, 'Second', 9),
      item(HASH, 'Third', 5),
      item(HASH, 'Fourth', 9),
    ]);
    assert.deepEqual(
      torrents.map((t) => [t.title, t.seeders]),
      [['Second', 9]]
    );
  });

  it('treats -1 and 999 seeders as unknown when comparing copies', async () => {
    for (const placeholder of [-1, 999]) {
      const torrents = await mapResults([
        item(HASH, 'Real', 12),
        item(HASH, 'Placeholder', placeholder),
      ]);
      assert.deepEqual(
        torrents.map((t) => [t.title, t.seeders]),
        [['Real', 12]]
      );
    }
  });

  it('keeps the trackers of both copies when a copy replaces another', async () => {
    const magnet = (trackers: string[]) =>
      `magnet:?xt=urn:btih:${HASH}` +
      trackers.map((t) => `&tr=${encodeURIComponent(t)}`).join('');
    const torrents = await mapResults([
      {
        ...item(HASH, 'With magnet', 1),
        guid: magnet([
          'udp://one.example:1/announce',
          'udp://two.example:2/announce',
        ]),
      },
      {
        ...item(HASH, 'Download only', 31),
        downloadUrl: 'https://indexer.example/download/1',
      },
      {
        ...item(HASH, 'Another magnet', 40),
        guid: magnet([
          'udp://two.example:2/announce',
          'udp://three.example:3/announce',
        ]),
      },
    ]);
    assert.equal(torrents.length, 1);
    assert.equal(torrents[0].title, 'Another magnet');
    assert.deepEqual(torrents[0].sources, [
      'udp://one.example:1/announce',
      'udp://two.example:2/announce',
      'udp://three.example:3/announce',
    ]);
  });
});
