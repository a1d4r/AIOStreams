import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  FilmCollection,
  OtherTitleRow,
  looksLikePack,
  normaliseName,
  otherTitleJudge,
  prepareTitles,
} from './other-title.js';

// a made-up collection of four parts; the second is requested
const saga: FilmCollection = {
  titles: [
    'Moon Saga: The Hidden Shore',
    'Лунная сага: Скрытый берег',
    'La Saga de la Lune : Le Rivage caché',
  ],
  collection: {
    names: ['Moon Saga Collection', 'Лунная сага (Коллекция)'],
    ord: 2,
    size: 4,
    others: [
      {
        titles: ['Moon Saga: The Silver Gate', 'Лунная сага: Серебряные врата'],
        ru: 'Лунная сага: Серебряные врата',
        en: 'Moon Saga: The Silver Gate',
      },
      {
        titles: [
          'Moon Saga: The Last Tide - Part 1',
          'La Saga de la Lune : La Dernière Marée - 1re partie',
        ],
        en: 'Moon Saga: The Last Tide - Part 1',
      },
      {
        titles: [
          'Moon Saga: The Last Tide - Part 2',
          'La Saga de la Lune : La Dernière Marée - 2e partie',
          'Лунная сага: Последний прилив. Часть вторая',
        ],
        ru: 'Лунная сага: Последний прилив. Часть вторая',
        en: 'Moon Saga: The Last Tide - Part 2',
      },
    ],
  },
};
const judgeSaga = otherTitleJudge([], 2004, saga);
const part = (i: number) => {
  const { ru, en } = saga.collection!.others[i];
  return { reason: 'part', partTitles: { ...(ru ? { ru } : {}), en } };
};
const comet = (filename: string, extra: Partial<OtherTitleRow> = {}) => ({
  filename,
  fileIdx: 0,
  torrentio: false,
  ...extra,
});
const torrentio = (filename: string, extra: Partial<OtherTitleRow> = {}) =>
  comet(filename, { torrentio: true, ...extra });

const matches = (name: string, title: string) =>
  prepareTitles([title]).some((t) => normaliseName(name).includes(t));

describe('other title: normalisation', () => {
  it('drops an apostrophe or reads it as a space', () => {
    for (const name of [
      'Wizards.Stone.2001.mkv',
      'Wizard.s.Stone.2001.mkv',
      'Wizard_s Stone',
      'Wizard  039 s Stone',
      'Wizard&#039;s Stone',
      'Wizard’s Stone',
    ]) {
      assert.ok(matches(name, "Wizard's Stone"), name);
    }
    assert.ok(
      matches('Le.Seigneur.de.l.Anneau.mkv', "Le Seigneur de l'Anneau")
    );
  });

  it('splits a number from a word and drops part words', () => {
    assert.equal(normaliseName('Film Part2'), ' film 2 ');
    assert.equal(normaliseName('Film1080p'), ' film 1080p ');
    for (const word of ['partie', 'parte', 'deel', 'del', 'Chapter', 'Vol.']) {
      assert.equal(normaliseName(`Film ${word} 2`), ' film 2 ', word);
    }
  });

  it('writes numbers of parts as digits', () => {
    assert.equal(normaliseName('Film 2ème partie'), ' film 2 ');
    assert.equal(normaliseName('Film 1 ère partie'), ' film 1 ');
    assert.equal(normaliseName('Film 1re partie'), ' film 1 ');
    assert.equal(normaliseName('Film 2nd'), ' film 2 ');
    assert.equal(normaliseName('Film Part I'), ' film 1 ');
    assert.equal(
      normaliseName('Lunnaya Saga i Bereg'),
      ' lunnaya saga i bereg '
    );
    assert.equal(normaliseName('Film II x Three'), ' film 2 10 3 ');
    assert.equal(normaliseName('Фильм. Часть вторая'), ' фильм 2 ');
    assert.equal(normaliseName('Film 04'), ' film 4 ');
  });

  it('folds case, ё and diacritics, keeps й', () => {
    assert.equal(normaliseName('Ёлка Мой Amélie Çà'), ' елка мой amelie ca ');
    assert.equal(normaliseName('Фильм 2001г.'), ' фильм 2001 г ');
    assert.equal(normaliseName('Salt & Pepper'), ' salt and pepper ');
  });

  it('finds a title of another script in a name', () => {
    assert.ok(matches('달의 전설.2010.1080p.WEB-DL-GROUP.mkv', '달의 전설'));
  });

  it('reads "N of N" as a count, not a part', () => {
    assert.equal(normaliseName('Film (3 диска из 3)'), ' film диска из 3 ');
    assert.equal(
      normaliseName('Film (VI эпизодов из VI)'),
      ' film эпизодов из 6 '
    );
    assert.equal(normaliseName('Film.1.of.2.avi'), ' film of 2 avi ');
    assert.equal(normaliseName('Film 3 1080p'), ' film 3 1080p ');
  });

  it('takes a subtitle of two significant words as a title', () => {
    assert.ok(
      prepareTitles(['Moon Saga: The Hidden Shore']).includes(
        ' the hidden shore '
      )
    );
    assert.ok(
      prepareTitles(['Film - The Long Night']).includes(' the long night ')
    );
    assert.ok(!prepareTitles(['Film: Rising']).includes(' rising '));
    assert.ok(!prepareTitles(['Film: Part 2']).includes(' 2 '));
  });
});

describe('other title: another part', () => {
  it('marks a file of another part, with both titles', () => {
    assert.deepEqual(
      judgeSaga(comet('Moon.Saga.The.Silver.Gate.2001.1080p.BluRay-GROUP.mkv')),
      part(0)
    );
  });

  it('keeps a file of the film with the collection in the name', () => {
    assert.equal(
      judgeSaga(
        comet('Moon.Saga.The.Hidden.Shore.2004.1080p.BluRay-GROUP.mkv')
      ),
      undefined
    );
  });

  it('finds a part by its number, in any form', () => {
    for (const [name, i] of [
      ['Moon.Saga.The.Last.Tide.Part2.2011.1080p.mkv', 2],
      ['Moon Saga The Last Tide Part I 2010 1080p.mkv', 1],
      ['La.Saga.de.la.Lune.La.Derniere.Maree.1re.partie.mkv', 1],
      ['La Saga de la Lune La Dernière Marée Partie 2.mkv', 2],
      ['Лунная сага. Последний прилив. Часть 2.mkv', 2],
    ] as const) {
      assert.deepEqual(judgeSaga(comet(name)), part(i), name);
    }
  });

  it('gives only the English title when TMDB has no Russian one', () => {
    assert.deepEqual(
      judgeSaga(comet('Moon.Saga.The.Last.Tide.Part.1.2010.mkv')),
      {
        reason: 'part',
        partTitles: { en: 'Moon Saga: The Last Tide - Part 1' },
      }
    );
  });

  it("does not take the film's own title of another part for one", () => {
    const dune = (titles: string[], other: string): FilmCollection => ({
      titles,
      collection: {
        names: ['Dune Collection'],
        ord: titles[0] === 'Dune' ? 1 : 2,
        size: 2,
        others: [{ titles: [other], en: other }],
      },
    });
    const file = comet('Dune.Part.Two.2024.2160p.WEB-DL-GROUP.mkv');
    assert.equal(
      otherTitleJudge([], 2024, dune(['Dune: Part Two'], 'Dune'))(file),
      undefined
    );
    assert.deepEqual(
      otherTitleJudge([], 2021, dune(['Dune'], 'Dune: Part Two'))(file),
      { reason: 'part', partTitles: { en: 'Dune: Part Two' } }
    );
  });

  it('names the torrent by one other part when the file has no title', () => {
    assert.deepEqual(
      judgeSaga(
        comet('01.mkv', { folderName: 'Moon.Saga.The.Silver.Gate.2001.1080p' })
      ),
      part(0)
    );
    assert.equal(
      judgeSaga(
        comet('01.mkv', {
          folderName: 'Moon Saga The Silver Gate + The Last Tide Part 1',
        })
      ),
      undefined
    );
  });

  it('does not read a count of discs as a part', () => {
    const film: FilmCollection = {
      titles: ['Film'],
      collection: {
        names: ['Film Collection'],
        ord: 1,
        size: 3,
        others: [{ titles: ['Film 3'], en: 'Film 3' }],
      },
    };
    const judge = otherTitleJudge([], 2009, film);
    assert.equal(judge(comet('Film (3 диска из 3) 2009 BDRip')), undefined);
    assert.equal(
      judge(comet('Film.3.2025.1080p.WEB-DL-GROUP.mkv'))?.reason,
      'part'
    );
  });
});

describe('other title: a pack with no file', () => {
  const judge = otherTitleJudge(['Film'], 2010, {
    titles: [],
    collection: null,
  });
  const pack = (name: string, extra: Partial<OtherTitleRow> = {}) =>
    judge(torrentio(name, { fileIdx: undefined, ...extra }))?.reason;

  it('marks a Torrentio torrent named like a pack', () => {
    for (const name of [
      'Film Trilogy 1080p BluRay-GROUP',
      'Film Duology 1080p',
      'Film Коллекция 1080p',
      'Film 2001-2011 1080p BluRay',
      'Film [2003 2004] 720p',
      'Film 1 2 3 1080p',
      'Film I II III 1080p',
      'Film Vol. 1 & Vol. 2 1080p',
      'Film 1 to 8 1080p',
      'Film 1-3 BDRip',
      'Film Complete 1080p BluRay',
    ]) {
      assert.equal(pack(name), 'pack', name);
    }
  });

  it('leaves single torrents, files of a pack and other addons', () => {
    assert.equal(looksLikePack('Film Complete 2001 1080p'), false);
    assert.equal(looksLikePack('Film.2010.1080p.WEB-DL-GROUP.mkv'), false);
    assert.equal(pack('Film.2010.1080p.WEB-DL-GROUP.mkv'), undefined);
    assert.equal(pack('Film Trilogy 1080p', { fileIdx: 0 }), undefined);
    assert.equal(
      pack('Film Trilogy 1080p', { folderName: 'Film Trilogy 1080p BluRay' }),
      undefined
    );
    assert.equal(pack('Film Trilogy 1080p', { torrentio: false }), undefined);
  });

  it('runs without TMDB', () => {
    const noTmdb = otherTitleJudge(['Film'], 2010, undefined);
    assert.equal(
      noTmdb(torrentio('Film Trilogy 1080p', { fileIdx: undefined }))?.reason,
      'pack'
    );
  });
});

describe('other title: a name without the title', () => {
  const name = (filename: string, extra: Partial<OtherTitleRow> = {}) =>
    judgeSaga(torrentio(filename, extra));

  it("marks an extra of another film's pack", () => {
    assert.deepEqual(
      name('Making of Other Film.mkv', {
        folderName: 'Other.Film.2003.1080p.BluRay-GROUP',
      }),
      { reason: 'name' }
    );
  });

  it('keeps a title in the name of the torrent', () => {
    assert.equal(
      name('Disc1.mkv', {
        folderName: 'Moon.Saga.The.Hidden.Shore.2004.1080p',
      }),
      undefined
    );
  });

  it("keeps a part of the title next to the film's year", () => {
    assert.equal(name('Saga.The.Hidden.2004.1080p.mkv'), undefined);
    assert.equal(name('2005 Saga The Hidden 1080p.mkv'), undefined);
    assert.deepEqual(name('Saga.The.Hidden.1999.1080p.mkv'), {
      reason: 'name',
    });
  });

  it('keeps the collection with the number of the part', () => {
    assert.equal(name('Moon.Saga.2.1080p.mkv'), undefined);
    assert.equal(name('Лунная сага 2.mkv'), undefined);
    assert.deepEqual(name('Moon.Saga.4.1080p.mkv'), { reason: 'name' });
  });

  it("keeps only this part's number in a torrent of the collection", () => {
    const folderName = 'Moon Saga Anthology 1080p';
    assert.equal(name('MS2.BDRip.mkv', { folderName }), undefined);
    assert.equal(name('MS2.BDRip.DTS.5.1.mkv', { folderName }), undefined);
    assert.deepEqual(name('MS2 MS3.mkv', { folderName }), { reason: 'name' });
  });

  it('is only for Torrentio and a known collection', () => {
    const file = { folderName: 'Other.Film.2003.1080p.BluRay-GROUP' };
    assert.equal(judgeSaga(comet('Making of Other Film.mkv', file)), undefined);
    assert.equal(
      otherTitleJudge(
        ['Moon Saga: The Hidden Shore'],
        2004,
        undefined
      )(torrentio('Making of Other Film.mkv', file)),
      undefined
    );
  });

  it('runs on a film with no collection', () => {
    const judge = otherTitleJudge([], 2010, {
      titles: ['Film'],
      collection: null,
    });
    assert.deepEqual(judge(torrentio('Other.2010.mkv')), { reason: 'name' });
    assert.equal(judge(torrentio('Film.2010.mkv')), undefined);
  });

  it('gives a pack before the name', () => {
    assert.deepEqual(name('Other Film Trilogy 1080p', { fileIdx: undefined }), {
      reason: 'pack',
    });
  });
});

describe('other title: time', () => {
  it('judges 3 000 results against 9 parts and 1 300 titles in time', () => {
    const word = (i: number) => `w${(i * 7919) % 1009}x`;
    const titlesOf = (p: number, n: number) =>
      Array.from(
        { length: n },
        (_, i) => `Saga ${word(p * 1000 + i)} ${word(i)} ${word(p)}`
      );
    const film: FilmCollection = {
      titles: titlesOf(0, 188),
      collection: {
        names: ['Saga Collection'],
        ord: 1,
        size: 9,
        others: Array.from({ length: 8 }, (_, p) => ({
          titles: titlesOf(p + 1, 140),
          en: `Saga ${p + 2}`,
        })),
      },
    };
    const start = performance.now();
    const judge = otherTitleJudge([], 2004, film);
    for (let i = 0; i < 3000; i++) {
      judge({
        filename: `Saga.${word(i)}.${word(i + 1)}.2004.1080p.WEB-DL.DDP5.1-GROUP.mkv`,
        folderName: i % 2 ? `Saga Collection ${word(i)} 1080p` : undefined,
        torrentio: i % 3 === 0,
        fileIdx: i % 5 ? 0 : undefined,
      });
    }
    const ms = performance.now() - start;
    assert.ok(ms < 150, `${ms.toFixed(1)} ms`);
  });

  it('reads long repeated names in linear time', () => {
    for (const name of [
      '1 & '.repeat(256),
      ' '.repeat(1024),
      'trilogy'.repeat(146),
      '1 '.repeat(100_000) + 'x',
      'Saga  039 '.repeat(100_000),
    ]) {
      const start = performance.now();
      looksLikePack(name);
      normaliseName(name);
      judgeSaga(torrentio(name, { fileIdx: undefined }));
      const ms = performance.now() - start;
      assert.ok(ms < 50, `${name.slice(0, 12)}: ${ms.toFixed(1)} ms`);
    }
  });

  const inTime = (label: string, run: () => unknown) => {
    const start = performance.now();
    run();
    const ms = performance.now() - start;
    assert.ok(ms < 50, `${label}: ${ms.toFixed(1)} ms`);
  };
  const spaces = ' '.repeat(30_000) + 'x:';

  it('reads a long title in time', () => {
    inTime('title', () => prepareTitles([spaces]));
  });

  it('reads a long name of the collection in time', () => {
    inTime('collection', () =>
      otherTitleJudge([], 2004, {
        titles: ['Film'],
        collection: { names: [spaces], ord: 1, size: 2, others: [] },
      })
    );
  });

  it('takes a title of 400 words in time', () => {
    const title = Array.from({ length: 400 }, (_, i) => `w${i}q`).join(' ');
    inTime('400 words', () =>
      otherTitleJudge([], 2004, { titles: [title], collection: null })
    );
  });

  it('reads a name of repeated years in time', () => {
    // two significant words far apart: long runs next to each year
    const title = `Alpha ${'the '.repeat(38)}Beta`;
    const judge = otherTitleJudge([], 2001, {
      titles: [title],
      collection: null,
    });
    const row = torrentio('2001 '.repeat(204));
    inTime('years', () => {
      for (let i = 0; i < 20; i++) judge(row);
    });
  });
});
