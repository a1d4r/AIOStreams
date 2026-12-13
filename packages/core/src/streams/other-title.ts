import type { Unconfirmed } from '../db/schemas.js';
import { decodeEntities } from '../utils/entities.js';
import type { FilmTitles } from '../metadata/tmdb.js';

/**
 * Results of a movie request that lead to another film: a file of another
 * part of the film's TMDB collection, a whole pack with no file given, or a
 * name without the film's title. Soft matching keeps them as unconfirmed.
 * Pure functions on names and titles, so they can be checked on saved
 * results without a request.
 */

/** A part of the collection other than the requested film. */
export interface CollectionPart {
  /** Every title TMDB has: original, alternative and translated. */
  titles: string[];
  /** The Russian title (the one of Russia first), if TMDB has one. */
  ru?: string;
  /** The English title. */
  en?: string;
}

export interface FilmCollection {
  /** Every title TMDB has for the requested film. */
  titles: string[];
  /** null when the film belongs to no collection. */
  collection: {
    /** Names of the collection, original and translated. */
    names: string[];
    /** The film's place among the dated parts by release date, from 1. */
    ord: number;
    /** The number of dated parts. */
    size: number;
    /** The other parts, by release date. */
    others: CollectionPart[];
  } | null;
}

/**
 * The film and its collection from TMDB's titles: the parts by release
 * date, the undated last; a part TMDB did not give is left out.
 */
export function filmCollection({
  film,
  collection,
  parts,
}: FilmTitles): FilmCollection {
  if (!collection) return { titles: film.titles, collection: null };
  const byDate = [...collection.parts].sort((a, b) =>
    a.date && b.date
      ? a.date.localeCompare(b.date)
      : a.date
        ? -1
        : b.date
          ? 1
          : 0
  );
  const dated = byDate.filter((p) => p.date);
  const loaded = new Map(parts.map((p) => [p.id, p]));
  return {
    titles: film.titles,
    collection: {
      names: collection.names,
      ord: dated.findIndex((p) => p.id === film.id) + 1,
      size: dated.length,
      others: byDate.flatMap((p) => {
        const part = p.id === film.id ? undefined : loaded.get(p.id);
        return part ? [{ titles: part.titles, ru: part.ru, en: part.en }] : [];
      }),
    },
  };
}

export interface OtherTitleRow {
  filename?: string;
  folderName?: string;
  torrentTitle?: string;
  fileIdx?: number;
  /** The row comes from Torrentio: the pack and name rules are only for it. */
  torrentio: boolean;
}

export type OtherTitleJudge = (row: OtherTitleRow) => Unconfirmed | undefined;

// the parser's limit on a name (a longer one is cut, not skipped)
const MAX_NAME = 1024;
const WORD_CHAR = String.raw`[\p{L}\p{N}_]`;
const numbered = (list: string, from: number) =>
  list.split(' ').map((w, i): [string, string] => [w, String(i + from)]);
const NUMBER_WORDS = new Map([
  ...numbered('one two three four five six seven eight nine ten', 1),
  ...numbered('первая вторая третья четвертая пятая', 1),
  ...numbered('ii iii iv v vi vii viii ix x', 2),
]);
const PART_WORDS = new Set(
  'part часть chapter episode эпизод vol volume ep partie parte deel del'.split(
    ' '
  )
);
const STOP = new Set(
  (
    'the of and a an or to in on at for with from и в с или на из к по о у за ' +
    'de la le el los las les der die das und di del da do dos des et ou y e'
  ).split(' ')
);
const isNumber = (word?: string) => !!word && /^\d+$/.test(word);
const isSignificant = (word: string) => !STOP.has(word) && !isNumber(word);

/**
 * A name or title as words between single spaces, with a space at each end:
 * case, diacritics and ё folded, apostrophes removed (or made a space: a
 * title's second form, matching "Philosopher.s.Stone"), numbers of parts
 * written as digits ("Part I", "2ème", "two", "IV"), part words dropped.
 */
export function normaliseName(text: string, apostrophe = ''): string {
  if (!text) return '';
  const tokens = decodeEntities(text.slice(0, MAX_NAME))
    // an entity a site cut down to "Sorcerer  039 s"
    .replace(
      new RegExp(`(?<=${WORD_CHAR})  0?39 (?=s(?!${WORD_CHAR}))`, 'gu'),
      "'"
    )
    .replace(/['’‘ʼ´`′]/gu, apostrophe)
    .replace(/(?<=\p{L})(?=\p{Nd})/gu, ' ')
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replaceAll('й', '\0')
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '')
    .replaceAll('\0', 'й')
    .replace(/(?<!\p{Nd})((?:19|20)\p{Nd}\p{Nd})г/gu, '$1 г')
    .replaceAll('&', ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/(?<=\p{Nd}) (?=(?:ere|eme)(?![\p{L}\p{N}]))/gu, '')
    .split(' ');
  const out: string[] = [];
  let afterPart = false;
  for (let word of tokens) {
    if (!word) continue;
    if (PART_WORDS.has(word)) {
      afterPart = true;
      continue;
    }
    // "Part I"; a lone "i" is not a number otherwise ("Garri Potter i ...")
    if (afterPart && word === 'i') word = '1';
    afterPart = false;
    word = word.replace(/^(\d+)(?:e|eme|er|ere|re|nd|rd|th|st)$/, '$1');
    word = (NUMBER_WORDS.get(word) ?? word).replace(/^0+(?=\d)/, '');
    out.push(word);
  }
  // "3 discs of 3", "VI эпизодов из VI": a count, not the number of a part
  const isOf = (word?: string) => word === 'of' || word === 'из';
  const counted = out.filter((word, i) => {
    const [a, b, c] = out.slice(i + 1, i + 4);
    const count =
      (isOf(a) && isNumber(b)) || (!isNumber(a) && isOf(b) && isNumber(c));
    return !(isNumber(word) && count);
  });
  return ` ${counted.join(' ')} `;
}

/** The whole title, as words, is in the name (both normalised). */
const has = (name: string, title: string) =>
  title.length > 2 && name.includes(title);

/**
 * Titles ready to look for: each title, its subtitle after ":", "–" or
 * " - " when it has two significant words, each in both forms.
 */
export function prepareTitles(titles: Iterable<string | undefined>): string[] {
  // cut first: the separator's \s* runs are quadratic on a long title
  const all = [...titles]
    .filter((t): t is string => !!t)
    .map((t) => t.slice(0, MAX_NAME));
  for (const title of [...all]) {
    if (!/[:–]|\s-\s/.test(title)) continue;
    const separator = /\s*[:–]\s*|\s+-\s+/.exec(title);
    const tail = separator
      ? title.slice(separator.index + separator[0].length)
      : '';
    if (
      normaliseName(tail).trim().split(' ').filter(isSignificant).length >= 2
    ) {
      all.push(tail);
    }
  }
  const out = new Set<string>();
  for (const title of all) {
    for (const form of [normaliseName(title), normaliseName(title, ' ')]) {
      if (form.trim()) out.add(form);
    }
  }
  return [...out];
}

/** Titles as a tree of words: a name is read once, word by word. */
class TitleIndex {
  private prefixes = new Set<string>();
  private groups = new Map<string, number[]>();

  add(titles: string[], group: number) {
    for (const title of titles) {
      const words = title.trim().split(' ');
      for (let n = 1; n <= words.length; n++) {
        this.prefixes.add(words.slice(0, n).join(' '));
      }
      const key = words.join(' ');
      this.groups.set(key, [...(this.groups.get(key) ?? []), group]);
    }
  }

  /** The length of the longest title of each group the name has. */
  longest(name: string): Map<number, number> {
    const found = new Map<number, number>();
    const words = name.trim().split(' ');
    for (let i = 0; i < words.length; i++) {
      let run = words[i];
      for (let j = i + 1; this.prefixes.has(run); j++) {
        for (const group of this.groups.get(run) ?? []) {
          found.set(group, Math.max(found.get(group) ?? 0, run.length));
        }
        if (j === words.length) break;
        run += ' ' + words[j];
      }
    }
    return found;
  }
}

const YEAR = /(?<!\d)(?:19[2-9]\d|20[0-3]\d)(?!\d)/g;
const PACK_WORD = new RegExp(
  '(?<!\\p{L})(?:(?:trilog|triolog|duolog|quadrilog|octalog|антологи|дилоги|' +
    `трилоги|кинотрилоги|коллекци|colecci)${WORD_CHAR}*|anthology|collection|` +
    'saga|pack|boxset|all parts?)(?!\\p{L})',
  'iu'
);
const PACK_RANGE = /(?<!\d)1\s*(?:to|-|–)\s*[2-9](?!\d)/i;
const PACK_ROMAN = new Map(
  'i ii iii iv v vi vii viii ix'.split(' ').map((r, i) => [r, i + 1])
);
const PACK_LINKS = new Set('& + and ja и y e et vol part часть'.split(' '));

/** Numbers of parts in a row: "1 2 3", "I II III", "Vol. 1 & Vol. 2". */
function listsParts(name: string): boolean {
  if (PACK_RANGE.test(name)) return true;
  let previous: number | undefined;
  let links = 0;
  for (const [token] of name.toLowerCase().matchAll(/\d+|\p{L}+|[&+]/gu)) {
    const n = isNumber(token)
      ? token.length <= 2
        ? Number(token)
        : undefined
      : PACK_ROMAN.get(token);
    if (n !== undefined) {
      if (previous !== undefined && n === previous + 1) return true;
      previous = n;
      links = 0;
    } else if (previous !== undefined && PACK_LINKS.has(token) && links < 2) {
      links++;
    } else {
      previous = undefined;
      links = 0;
    }
  }
  return false;
}

/** The name of a torrent looks like a pack of several films. */
export function looksLikePack(text: string): boolean {
  const name = text.slice(0, MAX_NAME);
  const years = name.match(YEAR) ?? [];
  return (
    PACK_WORD.test(name) ||
    new Set(years).size >= 2 ||
    listsParts(name) ||
    (years.length === 0 && /(?<!\p{L})complete(?!\p{L})/iu.test(name))
  );
}

// how the parser compares a folder with the file (no extension, no symbols;
// the extensions are copied from parser/streams.ts normaliseText)
const bare = (name: string) =>
  name
    .replace(
      /(mkv|mp4|avi|mov|wmv|flv|webm|m4v|mpg|mpeg|3gp|3g2|m2ts|ts|vob|ogv|ogm|divx|xvid|rm|rmvb|asf|mxf|mka|mks|mk3d|webm|f4v|f4p|f4a|f4b)$/i,
      ''
    )
    .replace(/[^\p{L}\p{N}+]/gu, '')
    .toLowerCase();

/**
 * The checks for one request. `film` is undefined when TMDB did not answer:
 * then only the pack rule is judged.
 */
export function otherTitleJudge(
  requestedTitles: string[],
  year: number | undefined,
  film: FilmCollection | undefined
): OtherTitleJudge {
  const filmTitles = prepareTitles([
    ...requestedTitles,
    ...(film?.titles ?? []),
  ]);
  const collection = film?.collection;
  const FILM = -1;
  const index = new TitleIndex();
  index.add(filmTitles, FILM);
  // a title of another part inside one of the film's is no evidence
  // ("Dune" on a request for "Dune: Part Two")
  collection?.others.forEach((part, i) =>
    index.add(
      prepareTitles(part.titles).filter(
        (t) => !filmTitles.some((f) => has(f, t))
      ),
      i
    )
  );
  // runs of the film's titles with two significant words, the shortest:
  // from a significant word on (a suffix before the year) and up to one (a
  // prefix after it); a longer run next to the year holds one of them
  const runs = new Set<string>();
  let longestRun = 0;
  for (const title of filmTitles) {
    const words = title.trim().split(' ');
    const sig = words.flatMap((w, i) => (isSignificant(w) ? [i] : []));
    const add = (a: number, b: number) => {
      runs.add(words.slice(a, b + 1).join(' '));
      longestRun = Math.max(longestRun, b + 1 - a);
    };
    for (let k = 0; k + 1 < sig.length; k++) {
      const [first, second] = [sig[k], sig[k + 1]];
      for (let b = second; b < (sig[k + 2] ?? words.length); b++) add(first, b);
      for (let a = first; a > (sig[k - 1] ?? -1); a--) add(a, second);
    }
  }
  const bases = (collection?.names ?? [])
    .map((n) =>
      normaliseName(
        n.slice(0, MAX_NAME).replace(/\s*(?:\(Коллекция\)|Collection)\s*$/i, '')
      )
    )
    .filter((n) => n.trim());

  // part of a title next to the film's year (±1): "Fellowship of the Ring 2001"
  // (the first 8 years: a name of repeated years is no title)
  const runNextToYear = (words: string[]) =>
    Number.isInteger(year) &&
    words
      .flatMap((word, i) =>
        /^\d{4}$/.test(word) && Math.abs(Number(word) - year!) <= 1 ? [i] : []
      )
      .slice(0, 8)
      .some((i) => {
        for (let n = 2; n <= longestRun; n++) {
          if (i - n >= 0 && runs.has(words.slice(i - n, i).join(' ')))
            return true;
          if (
            i + 1 + n <= words.length &&
            runs.has(words.slice(i + 1, i + 1 + n).join(' '))
          )
            return true;
        }
        return false;
      });

  const partMark = (i: number): Unconfirmed => {
    const { ru, en } = collection!.others[i];
    const partTitles = { ...(ru ? { ru } : {}), ...(en ? { en } : {}) };
    return { reason: 'part', ...(ru || en ? { partTitles } : {}) };
  };

  return (row) => {
    const { filename = '', torrentTitle } = row;
    if (
      row.torrentio &&
      row.fileIdx === undefined &&
      !row.folderName &&
      looksLikePack(filename)
    ) {
      return { reason: 'pack' };
    }
    const folder =
      row.folderName ??
      (torrentTitle && bare(torrentTitle) !== bare(filename)
        ? torrentTitle
        : '');
    const file = normaliseName(filename);
    const fold = normaliseName(folder);
    const inFile = index.longest(file);
    const inFolder = index.longest(fold);
    const requested = inFile.get(FILM) ?? 0;

    if (collection) {
      // the longest other part; on a tie the earlier one
      let other = -1;
      let otherLength = 0;
      for (const [group, length] of inFile) {
        if (group === FILM) continue;
        if (length > otherLength || (length === otherLength && group < other)) {
          [other, otherLength] = [group, length];
        }
      }
      if (otherLength > requested) return partMark(other);
      // no title in the file; the torrent is named by exactly one other part
      if (!requested && !otherLength && fold.trim() && !inFolder.has(FILM)) {
        const named = [...inFolder.keys()];
        if (named.length === 1) return partMark(named[0]);
      }
    }

    if (!row.torrentio || film === undefined) return undefined;
    if (requested || inFolder.has(FILM)) return undefined;
    const words = file.trim().split(' ');
    if (runNextToYear(words)) return undefined;
    if (collection) {
      // the collection and the number of the part: "The Lord of the Rings 1"
      if (bases.some((b) => has(file, `${b}${collection.ord} `)))
        return undefined;
      // a torrent named by the collection with only this part's number in
      // the file ("HP1" in an anthology); a number after a number is sound
      if (bases.some((b) => has(fold, b))) {
        const numbers = new Set(
          words
            .filter(
              (w, i) =>
                isNumber(w) &&
                Number(w) > 0 &&
                Number(w) <= collection.size &&
                !(i && isNumber(words[i - 1]))
            )
            .map(Number)
        );
        if (numbers.size === 1 && numbers.has(collection.ord)) return undefined;
      }
    }
    return { reason: 'name' };
  };
}
