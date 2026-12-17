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

// Run performSearch against a fake indexer and return the params of each request.
async function searchParams(
  metadata: Partial<SearchMetadata>,
  options: {
    season?: string;
    episode?: string;
    serverTitle?: string;
    seasonEpisodeStrategy?: string;
  } = {}
): Promise<Record<string, string>[]> {
  const requests: Record<string, string>[] = [];
  const capabilities: Capabilities = {
    server: { title: options.serverTitle ?? 'Indexer' },
    searching: {
      search: { available: true, supportedParams: ['q'] },
      'tv-search': { available: true, supportedParams: TV_PARAMS },
    },
  };
  const addon = Object.assign(Object.create(TorznabAddon.prototype), {
    logger: silentLogger,
    userData: {
      forceQuerySearch: false,
      paginate: false,
      seasonEpisodeStrategy: options.seasonEpisodeStrategy ?? 'dynamic',
    },
    api: {
      getCapabilities: async () => capabilities,
      search: async (_fn: string, params: Record<string, string>) => {
        requests.push({ ...params });
        return { results: [] };
      },
    },
  }) as {
    performSearch: (id: ParsedId, metadata: SearchMetadata) => Promise<unknown>;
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
  await addon.performSearch(parsedId, {
    titles: ['Some Show'],
    primaryTitle: 'Some Show',
    imdbId: 'tt0000001',
    ...metadata,
  } as SearchMetadata);
  return requests;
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
});
