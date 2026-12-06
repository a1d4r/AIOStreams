import type { ParsedStream } from '../db/schemas.js';
import { VIDEO_FILE_EXTENSIONS } from '../debrid/utils.js';

/**
 * Checks for releases that the season/episode check lets through on an
 * episode request because they carry no number that could be wrong (movies,
 * OVAs and specials shipped as a single file) or are numbered in another
 * scheme (fan edits that renumber the episodes they keep).
 */

const isVideoFilename = (name: string) => {
  const lower = name.toLowerCase();
  return VIDEO_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext));
};

// numbers that belong to the audio, codec or bit depth (`DDP5.1`, `AAC2.0`,
// `H.264`, `10-bit`) rather than to the episode
const TECHNICAL_NUMBERS =
  /(?<!\d[.,]?)\d[.,]\d(?![.,]?\d|[.\s_-]?bits?(?![a-z]))|(?<![a-z])[hx]\.26[45](?!\d)|\d+[\s_-]?bits?(?![a-z])/gi;

/**
 * Whether `name` carries `n` on its own: not inside a longer number, not
 * after a tag of up to three Latin letters (`x264`, `AC3`, `HDR10`, `S01`,
 * `v2`) and not before a unit (`1080p`, `4K`, `2ch`). Longer Latin words and
 * other letters around it don't count (`ShowName05`, `12END`, `№5`).
 */
const namesNumber = (name: string, n: number) =>
  new RegExp(
    `(?<!\\d|(?<![a-z])[a-z]{1,3})0*${n}(?!\\d|(?:p|i|k|ch|fps|bits?)(?![a-z]))`,
    'i'
  ).test(
    name
      // NFKC turns `№` into `No`, which would read as a tag
      .replace(/№/g, ' ')
      .normalize('NFKC')
      .replace(TECHNICAL_NUMBERS, ' ')
  );

/**
 * Whether a result is one video file that names no season, episode or air
 * date, nor any of `episodeNumbers` on its own (`Show 05.mkv`, which the
 * parser doesn't read as an episode).
 *
 * A file counts as part of a pack, and is kept, only when the addon sent the
 * size of its folder: the stream parser drops a folder size within 5% of the
 * file's, so a set `folderSize` means a larger folder. Most addons send none,
 * so an unnumbered file from a pack is dropped as well. Results whose file
 * isn't known yet (the name isn't a video file) are kept.
 */
export function isUnnumberedSingleFile(
  stream: ParsedStream,
  episodeNumbers: number[]
): boolean {
  const parsed = stream.parsedFile;
  if (!parsed || parsed.seasons?.length || parsed.episodes?.length) {
    return false;
  }
  if (parsed.date || parsed.seasonPack) return false;
  if (stream.folderSize) return false;
  const filename = stream.filename;
  if (!filename || !isVideoFilename(filename)) return false;
  return !episodeNumbers.some((n) => namesNumber(filename, n));
}

// lower case without accents, with each run of other characters turned into
// a space when it's only spaces, dots or underscores, or else into a dash
const foldName = (name: string) =>
  name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, (run) => (/^[\s._]+$/.test(run) ? ' ' : '-'));

// `Kaï` (also with a combining diaeresis) and `Fan-Kai` in any spelling
const FAN_KAI_MARKER =
  /(?<![\p{L}\p{N}])(?:fan[\s._-]?ka[iï]|kaï)(?![\p{L}\p{N}])/iu;

/**
 * Builds the check for "Kai" fan edits (Fan-Kai and the like) of the
 * requested series. These cut and renumber the episodes, so their numbers
 * don't match the series'.
 *
 * `Kaï` and `Fan-Kai` count anywhere in the name. A bare "Kai" only counts
 * right after one of the requested titles with nothing but spaces, dots or
 * underscores between (`Show.Name.Kai.14.mkv`), and not when the name has a
 * season and an episode, as character names and episode titles use it too
 * (`Show Name - Kai Returns`, `Show Name (Kai) 05`). Nothing counts when a
 * requested title has "Kai" in it.
 */
export function kaiFanEditCheck(
  requestedTitles: string[]
): (stream: ParsedStream) => boolean {
  const titleWords = requestedTitles.map((title) =>
    foldName(title).split(/[ -]/).filter(Boolean)
  );
  if (titleWords.some((words) => words.includes('kai'))) return () => false;
  // folded names hold only letters, digits, spaces and dashes, so the pattern
  // needs no Unicode classes, which are slow to compile for many titles
  const titlePatterns = titleWords
    .filter((words) => words.length)
    .map((words) => words.join('[ -]'));
  const titleThenKai = titlePatterns.length
    ? new RegExp(`(?<![^ -])(?:${titlePatterns.join('|')}) kai(?![^ -])`)
    : undefined;
  return (stream) => {
    const names = [stream.filename, stream.folderName].filter(
      (name): name is string => !!name
    );
    if (names.some((name) => FAN_KAI_MARKER.test(name.normalize('NFC')))) {
      return true;
    }
    if (
      !titleThenKai ||
      (stream.parsedFile?.seasons?.length && stream.parsedFile.episodes?.length)
    ) {
      return false;
    }
    return names.some((name) => titleThenKai.test(foldName(name)));
  };
}
