import { afterEach, before, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import StreamFilterer from './filterer.js';
import StreamDeduplicator from './deduplicator.js';
import { StreamContext } from './context.js';
import FileParser from '../parser/file.js';
import { StremioTransformer } from '../transformers/stremio.js';
import { TMDBMetadata } from '../metadata/tmdb.js';
import { AnimeDatabase } from '../anime-database/index.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import { IdParser } from '../utils/index.js';
import type { ParsedStream, UserData } from '../db/schemas.js';
import { FilmCollection, filmCollection } from './other-title.js';

const saga: FilmCollection = {
  titles: ['Moon Saga: The Hidden Shore', 'Лунная сага: Скрытый берег'],
  collection: {
    names: ['Moon Saga Collection'],
    ord: 2,
    size: 3,
    others: [
      {
        titles: ['Moon Saga: The Silver Gate'],
        ru: 'Лунная сага: Серебряные врата',
        en: 'Moon Saga: The Silver Gate',
      },
    ],
  },
};

const addon = (preset: string) => ({
  instanceId: preset,
  name: preset,
  resultPassthrough: false,
  preset: { id: preset, type: preset },
});

function makeStream(
  filename: string,
  preset = 'torrentio',
  extra: Partial<ParsedStream> = {}
): ParsedStream {
  return {
    id: Math.random().toString(),
    type: 'p2p',
    filename,
    parsedFile: FileParser.parse(filename),
    addon: addon(preset),
    torrent: { fileIdx: 0 },
    ...extra,
  } as unknown as ParsedStream;
}

function makeFilterer(softMatching = true) {
  return new StreamFilterer({
    uuid: 'test',
    yearMatching: { enabled: true, addons: ['jacred'] },
    softMatching: { enabled: softMatching },
  } as unknown as UserData);
}

const metadata = {
  title: 'Moon Saga: The Hidden Shore',
  titles: [{ title: 'Moon Saga: The Hidden Shore' }],
  year: 2004,
};

function context(
  collection: FilmCollection | undefined,
  type: 'movie' | 'series' = 'movie'
): any {
  const id = type === 'movie' ? 'tt0000001' : 'tt0000002:1:1';
  return {
    type,
    id,
    parsedId: IdParser.parse(id, type),
    isAnime: false,
    queryType: type,
    getPermittedPatterns: async () => ({
      permitted: new Set(),
      unrestricted: true,
    }),
    getMetadata: async () => metadata,
    getReleaseDates: async () => undefined,
    getCollection: async () => collection,
    getEpisodeAirDate: async () => undefined,
    getEpisodeRuntime: async () => undefined,
    getSeaDex: async () => undefined,
    toExpressionContext: () => ({ type, id }),
  };
}

const otherPart = 'Moon.Saga.The.Silver.Gate.2001.1080p.BluRay-GROUP.mkv';
const ownFile = 'Moon.Saga.The.Hidden.Shore.2004.1080p.BluRay-GROUP.mkv';
const extra = 'Making of Other Film.mkv';
const pack = 'Moon Saga Trilogy 1080p BluRay';
const partTitles = {
  ru: 'Лунная сага: Серебряные врата',
  en: 'Moon Saga: The Silver Gate',
};

const reasons = (streams: ParsedStream[]) =>
  streams.map((s) => s.unconfirmed?.reason);

describe('other title in the filterer', () => {
  const make = () => [
    makeStream(ownFile),
    makeStream(otherPart, 'comet'),
    makeStream(pack, 'torrentio', { torrent: {} } as Partial<ParsedStream>),
    makeStream(extra, 'torrentio', {
      folderName: 'Other.Film.2003.1080p.BluRay-GROUP',
    }),
  ];

  it('marks another part, a pack and a name, and counts them', async () => {
    const filterer = makeFilterer();
    const kept = await filterer.filter(make(), context(saga));
    assert.deepEqual(reasons(kept), [undefined, 'part', 'pack', 'name']);
    assert.deepEqual(kept[1].unconfirmed, { reason: 'part', partTitles });
    const { included } = filterer.getFilterStatistics();
    assert.deepEqual(included.unconfirmed.details, {
      part: 1,
      pack: 1,
      name: 1,
    });
    assert.equal(filterer.getFilterTimings().phases.otherTitle.count, 4);
  });

  it('marks nothing and removes nothing without soft matching', async () => {
    const kept = await makeFilterer(false).filter(make(), context(saga));
    assert.deepEqual(reasons(kept), [
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('marks nothing on a series', async () => {
    const kept = await makeFilterer().filter(make(), context(saga, 'series'));
    assert.deepEqual(reasons(kept), [
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('marks only a pack when TMDB did not answer', async () => {
    const kept = await makeFilterer().filter(make(), context(undefined));
    assert.deepEqual(reasons(kept), [undefined, undefined, 'pack', undefined]);
  });

  it('keeps the first check failed: a year, a mark of a built-in addon', async () => {
    const kept = await makeFilterer().filter(
      [
        makeStream(otherPart, 'jacred'),
        makeStream(otherPart, 'comet', { unconfirmed: { reason: 'date' } }),
      ],
      context(saga)
    );
    assert.deepEqual(kept[0].unconfirmed, {
      reason: 'year',
      releaseYear: 2001,
      titleYear: 2004,
    });
    assert.deepEqual(reasons(kept), ['year', 'date']);
  });

  it('joins a marked copy with a confirmed one', async () => {
    const folderName = 'Other.Film.2003.1080p.BluRay-GROUP';
    const streams = await makeFilterer().filter(
      [
        makeStream(extra, 'torrentio', { id: 'a', folderName }),
        makeStream(extra, 'torz', { id: 'b' }),
      ],
      context(saga)
    );
    assert.deepEqual(reasons(streams), ['name', undefined]);
    const kept = await new StreamDeduplicator({
      deduplicator: { enabled: true, keys: ['filename'], p2p: 'single_result' },
      presets: [{ instanceId: 'torrentio' }, { instanceId: 'torz' }],
      services: [],
    } as unknown as UserData).deduplicate(streams);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].unconfirmed, undefined);
  });

  it('gives the reason and the titles of the part in the response', async () => {
    const userData = {
      formatter: { id: 'torrentio' },
      presets: [],
      services: [],
    } as unknown as UserData;
    const response = await new StremioTransformer(userData).transformStreams(
      {
        success: true,
        data: {
          streams: await makeFilterer().filter(make(), context(saga)),
          statistics: [],
        },
        errors: [],
      },
      { userData },
      { provideStreamData: true, disableAutoplay: true }
    );
    const marks = JSON.parse(JSON.stringify(response)).streams.map(
      (s: any) => s.streamData.unconfirmed
    );
    assert.deepEqual(marks, [
      undefined,
      { reason: 'part', partTitles },
      { reason: 'pack' },
      { reason: 'name' },
    ]);
  });
});

describe('other title: the collection from TMDB', () => {
  before(async () => {
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
  });
  afterEach(() => mock.restoreAll());

  const movie = (id: number, title: string, collection?: number) => ({
    id,
    title,
    original_title: title,
    release_date: `${2000 + id}-05-01`,
    status: 'Released',
    belongs_to_collection: collection ? { id: collection } : null,
    alternative_titles: {
      titles: [{ title: `${title} Alt`, iso_3166_1: 'US' }],
    },
    translations: {
      translations: [
        {
          iso_3166_1: 'UA',
          iso_639_1: 'ru',
          name: '',
          english_name: '',
          data: { title: `${title} UA` },
        },
        {
          iso_3166_1: 'RU',
          iso_639_1: 'ru',
          name: '',
          english_name: '',
          data: { title: `${title} RU` },
        },
      ],
    },
  });

  // one TMDB: ids from 9101, a collection of three parts
  function mockTmdb(
    base: number,
    failCollection = false,
    failing: number[] = []
  ) {
    const paths: string[] = [];
    mock.method(
      TMDBMetadata.prototype as any,
      'fetchJson',
      async (path: string) => {
        paths.push(path);
        const id = Number(path.split('/')[2]);
        if (path.startsWith('/collection/')) {
          if (failCollection) throw new Error('500 - Internal Server Error');
          if (path.endsWith('/translations')) {
            return {
              id,
              translations: [
                {
                  iso_3166_1: 'RU',
                  iso_639_1: 'ru',
                  name: '',
                  english_name: '',
                  data: { title: 'Сага (Коллекция)' },
                },
              ],
            };
          }
          return {
            name: 'Saga Collection',
            parts: [3, 1, 2].map((n) => ({
              id: base + n,
              release_date: `${2000 + base + n}-05-01`,
            })),
          };
        }
        if (failing.includes(id))
          throw new Error('500 - Internal Server Error');
        return movie(id, `Film ${id - base}`, base);
      }
    );
    return paths;
  }

  it('takes the parts by date with their titles, then the cache', async () => {
    const paths = mockTmdb(9100);
    const tmdb = new TMDBMetadata({ apiKey: 'test' });
    const film = filmCollection(await tmdb.getFilmTitles(9102));
    assert.deepEqual(film.titles, [
      'Film 2',
      'Film 2',
      'Film 2 Alt',
      'Film 2 UA',
      'Film 2 RU',
    ]);
    assert.deepEqual(film.collection, {
      names: ['Saga Collection', 'Сага (Коллекция)'],
      ord: 2,
      size: 3,
      others: [
        {
          titles: ['Film 1', 'Film 1', 'Film 1 Alt', 'Film 1 UA', 'Film 1 RU'],
          ru: 'Film 1 RU',
          en: 'Film 1',
        },
        {
          titles: ['Film 3', 'Film 3', 'Film 3 Alt', 'Film 3 UA', 'Film 3 RU'],
          ru: 'Film 3 RU',
          en: 'Film 3',
        },
      ],
    });
    assert.equal(paths.length, 5);
    assert.deepEqual(filmCollection(await tmdb.getFilmTitles(9102)), film);
    assert.equal(paths.length, 5);
  });

  it('leaves out a part that fails, then asks for it again', async () => {
    const failing = [9301];
    mockTmdb(9300, false, failing);
    const tmdb = new TMDBMetadata({ apiKey: 'test' });
    const film = filmCollection(await tmdb.getFilmTitles(9302));
    assert.equal(film.collection?.ord, 2);
    assert.equal(film.collection?.size, 3);
    assert.deepEqual(
      film.collection?.others.map((p) => p.en),
      ['Film 3']
    );
    failing.length = 0;
    const again = filmCollection(await tmdb.getFilmTitles(9302));
    assert.deepEqual(
      again.collection?.others.map((p) => p.en),
      ['Film 1', 'Film 3']
    );
  });

  it('gives nothing when the collection fails, and a pack still counts', async () => {
    mockTmdb(9200, true);
    mock.method(AnimeDatabase.prototype, 'getEntryById', async () => null);
    mock.method(StreamContext.prototype, 'getMetadata', async () => ({
      ...metadata,
      tmdbId: 9202,
    }));
    const userData = {
      uuid: 'test',
      tmdbApiKey: 'test',
      softMatching: { enabled: true },
    } as unknown as UserData;
    const ctx = await StreamContext.create('movie', 'tt0000003', userData);
    assert.equal(await ctx.getCollection(), undefined);
    const kept = await makeFilterer().filter(
      [
        makeStream(otherPart, 'comet'),
        makeStream(pack, 'torrentio', { torrent: {} } as Partial<ParsedStream>),
        makeStream(extra, 'torrentio'),
      ],
      ctx
    );
    assert.deepEqual(reasons(kept), [undefined, 'pack', undefined]);
  });
});
