import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; the debrid services import each other.
import '../index.js';
import {
  parseFileNames,
  selectFileInTorrentOrNZB,
  selectableFileNames,
} from './utils.js';
import type { DebridFile, TitleMetadata } from './base.js';

// A movie edition with extras: the parser reads "parts 2 & 3" of an extra as
// episodes 2 and 3, and the movie's name carries no year.
const TITLE = 'Some Movie (1985) [Fan Edition] [BDRemux 1080p]';
const MOVIE = 'Some Movie 1 [Fan Edition].mkv';
const EXTRA = '[Q&A] 04 Shooting Some Movie parts 2 & 3 together.mkv';

async function select(files: DebridFile[], metadata: TitleMetadata) {
  const parsed = await parseFileNames(selectableFileNames(TITLE, files));
  const size = files.reduce((sum, f) => sum + f.size, 0);
  const file = await selectFileInTorrentOrNZB(
    { title: TITLE, hash: '0'.repeat(40), size, type: 'torrent', sources: [] },
    { id: -1, status: 'cached', files },
    parsed,
    metadata
  );
  return file?.name;
}

describe('selectFileInTorrentOrNZB, episode numbers on a movie request', () => {
  it('gives an extra read as episodes no bonus over the movie', async () => {
    const files: DebridFile[] = [
      { index: 0, name: MOVIE, size: 30_000_000_000 },
      { index: 1, name: EXTRA, size: 19_000_000 },
    ];
    assert.equal(
      await select(files, { titles: ['Some Movie'], year: 1985 }),
      MOVIE
    );
  });

  it('still prefers the requested episode on a show request', async () => {
    const files: DebridFile[] = [
      { index: 0, name: 'Some Show Extras.mkv', size: 3_000_000_000 },
      { index: 1, name: 'Some Show - 03 [1080p].mkv', size: 1_000_000_000 },
    ];
    assert.equal(
      await select(files, { titles: ['Some Show'], episode: 3 }),
      'Some Show - 03 [1080p].mkv'
    );
  });
});
