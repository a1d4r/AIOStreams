import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import '../../index.js';
import { TorznabAddon } from './addon.js';
import type { UnprocessedTorrent } from '../../debrid/index.js';
import type { TorznabSearchResultItem } from '../base/nab/api.js';

const HASH = 'a'.repeat(40);

// Run the result mapping without a real search.
function mapResult(comments: string | undefined) {
  const result: TorznabSearchResultItem = {
    title: 'Venom.2018.HDRip',
    guid: 'guid-1',
    comments,
    enclosure: [],
    torznab: { infohash: HASH },
  };
  const addon = Object.assign(Object.create(TorznabAddon.prototype), {
    getSearchMetadata: async () => ({}),
    performSearch: async () => ({
      results: [result],
      meta: { searchType: 'query' },
    }),
  }) as { _searchTorrents: (id: unknown) => Promise<UnprocessedTorrent[]> };
  return addon._searchTorrents({});
}

describe('TorznabAddon info URL', () => {
  it('takes the release page from <comments>', async () => {
    const [torrent] = await mapResult(
      'http://rutor.info/torrent/669136/venom_venom-2018-hdrip'
    );
    assert.equal(torrent.hash, HASH);
    assert.equal(
      torrent.infoUrl,
      'http://rutor.info/torrent/669136/venom_venom-2018-hdrip'
    );
  });

  it('drops a <comments> value that is not an http(s) URL', async () => {
    const [torrent] = await mapResult('javascript:alert(1)');
    assert.equal(torrent.infoUrl, undefined);
  });

  it('leaves the info URL unset without <comments>', async () => {
    const [torrent] = await mapResult(undefined);
    assert.equal(torrent.infoUrl, undefined);
  });
});

const OTHER = 'b'.repeat(40);

function item(
  hash: string,
  title: string,
  seeders?: number,
  pubDate?: string
): TorznabSearchResultItem {
  return {
    title,
    guid: title,
    pubDate,
    enclosure: [],
    torznab: { infohash: hash, seeders },
  };
}

function mapResults(results: TorznabSearchResultItem[]) {
  const addon = Object.assign(Object.create(TorznabAddon.prototype), {
    getSearchMetadata: async () => ({}),
    performSearch: async () => ({ results, meta: { searchType: 'query' } }),
  }) as { _searchTorrents: (id: unknown) => Promise<UnprocessedTorrent[]> };
  return addon._searchTorrents({});
}

describe('TorznabAddon repeated hash', () => {
  it('keeps the whole copy with more seeders, in the first copy place', async () => {
    const torrents = await mapResults([
      item(HASH, 'Old copy', 1, 'Wed, 31 Dec 2025 10:00:00 +0000'),
      item(OTHER, 'Other release', 5),
      item(HASH, 'Fresh copy | [Dub]', 31, 'Fri, 30 Jan 2026 10:00:00 +0000'),
    ]);
    assert.deepEqual(
      torrents.map((t) => [t.hash, t.title, t.seeders]),
      [
        [HASH, 'Fresh copy | [Dub]', 31],
        [OTHER, 'Other release', 5],
      ]
    );
    assert.equal(torrents[0].guid, 'Fresh copy | [Dub]');
    const fresh = await mapResults([
      item(HASH, 'Fresh copy | [Dub]', 31, 'Fri, 30 Jan 2026 10:00:00 +0000'),
    ]);
    assert.equal(torrents[0].age, fresh[0].age);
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
    const unknownRepeat = await mapResults([
      item(HASH, 'First', 3),
      item(HASH, 'Unknown', -1),
    ]);
    assert.deepEqual(
      unknownRepeat.map((t) => [t.title, t.seeders]),
      [['First', 3]]
    );
    const unknownFirst = await mapResults([
      item(HASH, 'First'),
      item(HASH, 'Known', 40),
    ]);
    assert.deepEqual(
      unknownFirst.map((t) => [t.title, t.seeders]),
      [['First', undefined]]
    );
  });
});

describe('TorznabAddon repeated hash, more copies', () => {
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
});

describe('TorznabAddon repeated hash, trackers', () => {
  it('keeps the trackers of both copies when a copy replaces another', async () => {
    const magnet = (trackers: string[]) =>
      `magnet:?xt=urn:btih:${HASH}` +
      trackers.map((t) => `&tr=${encodeURIComponent(t)}`).join('');
    const withMagnet = (trackers: string[], title: string, seeders: number) => {
      const result = item(HASH, title, seeders);
      result.torznab = { ...result.torznab, magneturl: magnet(trackers) };
      return result;
    };
    const torrents = await mapResults([
      withMagnet(
        ['udp://one.example:1/announce', 'udp://two.example:2/announce'],
        'With magnet',
        1
      ),
      {
        ...item(HASH, 'Torrent file only', 31),
        enclosure: [
          {
            url: 'https://indexer.example/download/1',
            type: 'application/x-bittorrent',
          },
        ],
      },
      withMagnet(
        ['udp://two.example:2/announce', 'udp://three.example:3/announce'],
        'Another magnet',
        40
      ),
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
