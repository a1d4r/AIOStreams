import { afterEach, before, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import '../../../index.js';
import { settingsStore } from '../../../config/index.js';
import { SettingsRepository } from '../../../db/repositories/settings.js';
import { TorznabAddon } from '../../torznab/addon.js';
import type { Capabilities } from './api.js';
import type { SearchMetadata } from '../debrid.js';
import type { ParsedId } from '../../../utils/id-parser.js';

const noop = () => {};
const silentLogger = { debug: noop, info: noop, warn: noop, error: noop };

const TV_PARAMS = ['q', 'imdbid', 'season', 'ep'];

type FakeResponse = { results: { title: string }[]; total?: number };

// `count` fake results, unique per request params
function items(count: number, params: Record<string, string>) {
  return Array.from({ length: count }, (_, i) => ({
    title: `${JSON.stringify(params)} ${i}`,
  }));
}

// Run performSearch against a fake indexer and return the params of each
// request and the results the search kept.
async function search(
  metadata: Partial<SearchMetadata>,
  options: {
    season?: string;
    episode?: string;
    serverTitle?: string;
    seasonEpisodeStrategy?: string;
    limitMax?: number;
    paginate?: boolean;
    respond?: (params: Record<string, string>) => FakeResponse;
  } = {}
): Promise<{
  requests: Record<string, string>[];
  results: { title: string }[];
}> {
  const requests: Record<string, string>[] = [];
  const capabilities: Capabilities = {
    server: { title: options.serverTitle ?? 'Indexer' },
    limits: options.limitMax ? { max: options.limitMax } : undefined,
    searching: {
      search: { available: true, supportedParams: ['q'] },
      'tv-search': { available: true, supportedParams: TV_PARAMS },
    },
  };
  const addon = Object.assign(Object.create(TorznabAddon.prototype), {
    logger: silentLogger,
    userData: {
      forceQuerySearch: false,
      paginate: options.paginate ?? false,
      seasonEpisodeStrategy: options.seasonEpisodeStrategy ?? 'dynamic',
    },
    api: {
      getCapabilities: async () => capabilities,
      search: async (_fn: string, params: Record<string, string>) => {
        requests.push({ ...params });
        return options.respond?.(params) ?? { results: [] };
      },
    },
  }) as {
    performSearch: (
      id: ParsedId,
      metadata: SearchMetadata
    ) => Promise<{ results: { title: string }[] }>;
  };
  const parsedId = {
    type: 'imdbId',
    value: 'tt0000001',
    fullId: 'tt0000001:1:1',
    externalType: 'imdb',
    mediaType: 'series',
    season: options.season ?? '1',
    episode: options.episode ?? '1',
  } as ParsedId;
  const { results } = await addon.performSearch(parsedId, {
    titles: ['Some Show'],
    primaryTitle: 'Some Show',
    imdbId: 'tt0000001',
    ...metadata,
  } as SearchMetadata);
  return { requests, results };
}

async function searchParams(
  metadata: Partial<SearchMetadata>,
  options: Parameters<typeof search>[1] = {}
): Promise<Record<string, string>[]> {
  return (await search(metadata, options)).requests;
}

describe('nab id search season params', () => {
  before(async () => {
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
  });
  afterEach(() => mock.restoreAll());

  it('sends no season or episode for a show with one season', async () => {
    const requests = await searchParams({ seasonCount: 1 });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].imdbid, '0000001');
    assert.equal(requests[0].season, undefined);
    assert.equal(requests[0].ep, undefined);
  });

  it('leaves out the episode fallback for a show with one season', async () => {
    const requests = await searchParams(
      { seasonCount: 1 },
      { seasonEpisodeStrategy: 'episodeFirst' }
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].season, undefined);
    assert.equal(requests[0].ep, undefined);
  });

  it('keeps the season for a show with several seasons', async () => {
    const [request] = await searchParams({ seasonCount: 2 });
    assert.equal(request.season, '1');
  });

  it('keeps the season when the season count is unknown', async () => {
    const [request] = await searchParams({});
    assert.equal(request.season, '1');
  });

  it('keeps the season of a date-based show', async () => {
    const [request] = await searchParams({
      seasonCount: 1,
      isDateBased: true,
      episodeAirDate: '2024-03-05',
      airDates: ['2024-03-05'],
    });
    assert.equal(request.season, '2024');
    assert.equal(request.ep, '03/05');
  });

  it('keeps the season and episode for indexers that need them', async () => {
    const [request] = await searchParams(
      { seasonCount: 1 },
      { serverTitle: 'StremThru', seasonEpisodeStrategy: 'episode' }
    );
    assert.equal(request.season, '1');
    assert.equal(request.ep, '1');
  });

  it('repeats the search with season and episode when the id search hits the limit', async () => {
    const { requests, results } = await search(
      { seasonCount: 1 },
      {
        seasonEpisodeStrategy: 'episode',
        limitMax: 3,
        respond: (params) => ({ results: items(params.ep ? 1 : 3, params) }),
      }
    );
    assert.equal(requests.length, 2);
    assert.equal(requests[0].season, undefined);
    assert.equal(requests[1].imdbid, '0000001');
    assert.equal(requests[1].season, '1');
    assert.equal(requests[1].ep, '1');
    assert.deepEqual(results, items(1, requests[1]));
  });

  it('searches once when the id search is under the limit', async () => {
    const requests = await searchParams(
      { seasonCount: 1 },
      {
        seasonEpisodeStrategy: 'episode',
        limitMax: 3,
        respond: (params) => ({ results: items(2, params) }),
      }
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].season, undefined);
  });

  it('repeats the search when the indexer reports more results than it sent', async () => {
    const requests = await searchParams(
      { seasonCount: 1 },
      {
        seasonEpisodeStrategy: 'episode',
        limitMax: 3,
        respond: (params) => ({ results: items(2, params), total: 50 }),
      }
    );
    assert.equal(requests.length, 2);
    assert.equal(requests[1].season, '1');
  });

  it('keeps the season fallback of the repeated search', async () => {
    const requests = await searchParams(
      { seasonCount: 1 },
      {
        seasonEpisodeStrategy: 'episodeFirst',
        limitMax: 3,
        respond: (params) => ({
          results: items(params.ep ? 0 : params.season ? 1 : 3, params),
        }),
      }
    );
    assert.equal(requests.length, 3);
    assert.equal(requests[1].ep, '1');
    assert.equal(requests[2].season, '1');
    assert.equal(requests[2].ep, undefined);
  });

  it('repeats the search when pagination stops before the total', async () => {
    const requests = await searchParams(
      { seasonCount: 1 },
      {
        seasonEpisodeStrategy: 'episode',
        limitMax: 3,
        paginate: true,
        respond: (params) => ({
          results: items(params.ep ? 1 : 3, params),
          total: params.ep ? 1 : 30,
        }),
      }
    );
    const idOnly = requests.filter((r) => r.season === undefined);
    assert.equal(idOnly.length, 5);
    assert.equal(requests.length, 6);
    assert.equal(requests[5].season, '1');
  });

  it('searches once when pagination reaches the total', async () => {
    const requests = await searchParams(
      { seasonCount: 1 },
      {
        seasonEpisodeStrategy: 'episode',
        limitMax: 3,
        paginate: true,
        respond: (params) => ({ results: items(3, params), total: 6 }),
      }
    );
    assert.equal(requests.length, 2);
    assert.ok(requests.every((r) => r.season === undefined));
  });

  it('keeps the id search results when the repeated search finds nothing', async () => {
    const { requests, results } = await search(
      { seasonCount: 1 },
      {
        seasonEpisodeStrategy: 'episodeFirst',
        limitMax: 3,
        respond: (params) => ({
          results: items(params.season ? 0 : 3, params),
        }),
      }
    );
    assert.equal(requests.length, 3);
    assert.deepEqual(results, items(3, requests[0]));
  });

  describe('pagination without a total', () => {
    // the same page whatever the offset: an indexer that ignores it
    const samePage = (count: number) => (params: Record<string, string>) => {
      const { offset, ...rest } = params;
      return { results: items(params.ep ? 1 : count, rest) };
    };
    const paginated = (respond: (p: Record<string, string>) => FakeResponse) =>
      searchParams(
        { seasonCount: 1 },
        {
          seasonEpisodeStrategy: 'episode',
          limitMax: 3,
          paginate: true,
          respond,
        }
      );

    it('searches once when a short page is repeated', async () => {
      const requests = await paginated(samePage(2));
      assert.equal(requests.length, 2);
      assert.equal(requests[1].offset, '2');
      assert.ok(requests.every((r) => r.season === undefined));
    });

    it('repeats the search when a full page is repeated', async () => {
      const requests = await paginated(samePage(3));
      // the repeated search paginates too: its second page is a duplicate
      assert.equal(requests.length, 4);
      assert.equal(requests[1].offset, '3');
      assert.equal(requests[1].season, undefined);
      assert.equal(requests[2].season, '1');
      assert.equal(requests[2].ep, '1');
      assert.equal(requests[2].offset, undefined);
    });

    it('searches once when the next page is empty', async () => {
      const requests = await paginated((params) => ({
        results: items(params.offset ? 0 : 3, params),
      }));
      assert.equal(requests.length, 2);
      assert.ok(requests.every((r) => r.season === undefined));
    });

    it('repeats the search when it stops at the page limit', async () => {
      const requests = await paginated((params) => ({
        results: items(params.ep ? 1 : 3, params),
      }));
      // 5 id pages, then the repeated search, which paginates on its own
      assert.ok(requests.slice(0, 5).every((r) => r.season === undefined));
      assert.equal(requests[5].season, '1');
      assert.equal(requests[5].ep, '1');
      assert.equal(requests[5].offset, undefined);
      assert.ok(requests.slice(5).every((r) => r.ep === '1'));
    });
  });
});
