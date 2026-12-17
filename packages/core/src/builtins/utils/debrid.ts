import {
  BuiltinServiceId,
  constants,
  createLogger,
  getTimeTakenSincePoint,
  mergeParsedMediaInfos,
  parseMediaInfo,
} from '../../utils/index.js';
import {
  BuiltinDebridServices,
  DebridFile,
  getDebridService,
  selectFileInTorrentOrNZB,
  Torrent,
  TorrentWithSelectedFile,
  NZBWithSelectedFile,
  NZB,
  UnprocessedTorrent,
  isSeasonWrong,
  isEpisodeWrong,
  isTitleWrong,
  isCountryWrong,
  DebridDownload,
  isNotVideoFile,
  hasTooManySelectableFiles,
  isTorrentDebridService,
  isUsenetDebridService,
  TitleMetadata,
  hashNzbUrl,
  sentNzbHash,
  parseFileNames,
  DebridError,
} from '../../debrid/index.js';
import {
  hasTranslationOfRussianOriginal,
  isOlderNamesake,
} from '../../debrid/namesake.js';
import type { Unconfirmed } from '../../db/schemas.js';
import { ParsedResult } from '@aiostreams/release-parser';
import { parseTorrentTitleCached } from '../../parser/title.js';
import {
  preprocessTitle,
  normaliseTitle,
  extractInfoHashFromMagnet,
  base32ToHex,
} from '../../parser/utils.js';
export { extractInfoHashFromMagnet };

const logger = createLogger('debrid');

type Metadata = TitleMetadata;

export function validateInfoHash(
  infoHash: string | undefined
): string | undefined {
  if (!infoHash) return undefined;
  if (/^[a-f0-9]{40}$/i.test(infoHash)) return infoHash.toLowerCase();
  if (/^[a-z2-7]{32}$/i.test(infoHash)) return base32ToHex(infoHash);
  return undefined;
}

/** A seeder count indexers send as a placeholder (-1, 999) is unknown. */
function knownSeeders(seeders: number | undefined): number | undefined {
  return seeders === undefined || [-1, 999].includes(seeders)
    ? undefined
    : seeders;
}

/**
 * Whether a repeated copy of a torrent should replace the one already kept:
 * only when both seeder counts are known and the copy has more.
 */
export function hasMoreSeeders(
  copy: Pick<UnprocessedTorrent, 'seeders'>,
  kept: Pick<UnprocessedTorrent, 'seeders'>
): boolean {
  const copySeeders = knownSeeders(copy.seeders);
  const keptSeeders = knownSeeders(kept.seeders);
  return (
    copySeeders !== undefined &&
    keptSeeders !== undefined &&
    copySeeders > keptSeeders
  );
}

export function extractTrackersFromMagnet(magnet: string): string[] {
  return new URL(magnet.replace('&amp;', '&')).searchParams
    .getAll('tr')
    .filter((tracker) => tracker.trim() !== '');
}

type ValidationFailure =
  | { drop: 'country' | 'title' | 'season' | 'episode' }
  // kept by soft matching
  | { unconfirmed: Unconfirmed };

/** The first check of the title a text search result fails, if any. */
function getTitleMismatch(
  rawTitle: string | undefined,
  parsed: ParsedResult,
  metadata: Metadata,
  normTitles: Set<string> | null,
  ageHours?: number
): { drop: 'country' | 'title'; unconfirmed: Unconfirmed } | undefined {
  if (isCountryWrong(parsed, metadata)) {
    return { drop: 'country', unconfirmed: { reason: 'title' } };
  }
  // a namesake of the same year whose name passes the check below
  const namesakeDates = isOlderNamesake(rawTitle, ageHours, metadata);
  if (namesakeDates) {
    logger.debug('Release is older than the title', { rawTitle });
    return { drop: 'title', unconfirmed: { reason: 'date', ...namesakeDates } };
  }
  if (hasTranslationOfRussianOriginal(rawTitle, metadata)) {
    logger.debug('Release is a translation of a Russian title', {
      rawTitle,
    });
    return { drop: 'title', unconfirmed: { reason: 'dub' } };
  }
  if (normTitles !== null) {
    const preprocessedTitle = preprocessTitle(
      parsed.title ?? '',
      [rawTitle],
      metadata.titles
    );
    if (
      !normTitles.has(normaliseTitle(preprocessedTitle)) &&
      isTitleWrong({ title: preprocessedTitle }, metadata)
    ) {
      return { drop: 'title', unconfirmed: { reason: 'title' } };
    }
  }
  return undefined;
}

/**
 * With soft matching a result of another title is kept, marked unconfirmed,
 * unless it also fails the season or episode check.
 */
function getValidationFailure(
  rawTitle: string | undefined,
  parsed: ParsedResult,
  metadata: Metadata,
  confirmed: boolean | undefined,
  normTitles: Set<string> | null,
  ageHours: number | undefined,
  softMatching: boolean
): ValidationFailure | null {
  const mismatch =
    confirmed !== true
      ? getTitleMismatch(rawTitle, parsed, metadata, normTitles, ageHours)
      : undefined;
  if (mismatch && !softMatching) return { drop: mismatch.drop };
  if (isSeasonWrong(parsed, metadata)) return { drop: 'season' };
  if (isEpisodeWrong(parsed, metadata)) return { drop: 'episode' };
  return mismatch ? { unconfirmed: mismatch.unconfirmed } : null;
}

// Drops what the validation in processTorrentsForDebridService would discard
// anyway, before work that it would waste: a .torrent download, a debrid check.
export function filterTorrentsFailingValidation<T extends UnprocessedTorrent>(
  torrents: T[],
  metadata: Metadata | undefined,
  stage: string,
  softMatching: boolean = false
): T[] {
  if (!metadata || torrents.length === 0) return torrents;

  const parsedTitlesMap = new Map<string, ParsedResult>();
  for (const t of torrents) {
    const key = t.title ?? '';
    if (!parsedTitlesMap.has(key)) {
      parsedTitlesMap.set(key, parseTorrentTitleCached(key));
    }
  }
  const normTitles: Set<string> | null = metadata.titles?.length
    ? new Set(metadata.titles.map(normaliseTitle))
    : null;

  const filtered = torrents.filter((torrent) => {
    const parsed = parsedTitlesMap.get(torrent.title ?? '');
    if (!parsed) return true;
    const failure = getValidationFailure(
      torrent.title,
      parsed,
      metadata,
      torrent.confirmed,
      normTitles,
      torrent.age,
      softMatching
    );
    return !failure || !('drop' in failure);
  });

  if (filtered.length < torrents.length) {
    logger.debug(`Filtered torrents before ${stage}`, {
      before: torrents.length,
      after: filtered.length,
    });
  }

  return filtered;
}

export async function processTorrents(
  torrents: Torrent[],
  debridServices: BuiltinDebridServices,
  stremioId: string,
  metadata?: Metadata,
  clientIp?: string,
  checkOwned: boolean = true,
  softMatching: boolean = false
): Promise<{
  results: TorrentWithSelectedFile[];
  errors: { serviceId: BuiltinServiceId; error: Error }[];
  serviceTimings: Record<
    string,
    {
      magnetCheckMs: number;
      processingMs: number;
      totalMs: number;
      cachedCount: number;
      uncachedCount: number;
      torrentsIn: number;
    }
  >;
}> {
  if (torrents.length === 0) {
    return { results: [], errors: [], serviceTimings: {} };
  }
  const results: TorrentWithSelectedFile[] = [];
  const errors: { serviceId: BuiltinServiceId; error: Error }[] = [];

  // Pre-compute title parsing once, shared across all parallel service calls.
  const sharedParsedTitlesMap = new Map<string, ParsedResult>();
  for (const t of torrents) {
    const key = t.title ?? '';
    if (!sharedParsedTitlesMap.has(key)) {
      sharedParsedTitlesMap.set(key, parseTorrentTitleCached(key));
    }
  }

  // Releases of another title, season or episode would be dropped after
  // their hashes were checked with every service, and a search can return
  // hundreds of them.
  torrents = filterTorrentsFailingValidation(
    torrents,
    metadata,
    'debrid check',
    softMatching
  );

  // Run all service checks in parallel and collect both results and errors
  const servicePromises = debridServices.map(async (service) => {
    try {
      const { checkError, ...serviceResult } =
        await processTorrentsForDebridService(
          torrents,
          service,
          stremioId,
          metadata,
          clientIp,
          checkOwned,
          sharedParsedTitlesMap,
          softMatching
        );
      return {
        serviceId: service.id,
        ...serviceResult,
        error: checkError ?? null,
      };
    } catch (error) {
      if (error instanceof Error && error.stack) {
        delete error.stack;
      }
      logger.error(`Error processing torrents for ${service.id}:`, error);
      return {
        serviceId: service.id,
        results: [],
        error,
        magnetCheckMs: 0,
        processingMs: 0,
        totalMs: 0,
        cachedCount: 0,
        uncachedCount: 0,
        torrentsIn: torrents.length,
      };
    }
  });

  const settledResults = await Promise.all(servicePromises);

  const serviceTimings: Record<
    string,
    {
      magnetCheckMs: number;
      processingMs: number;
      totalMs: number;
      cachedCount: number;
      uncachedCount: number;
      torrentsIn: number;
      hasError?: boolean;
    }
  > = {};

  for (const {
    results: serviceResults,
    error,
    serviceId,
    magnetCheckMs,
    processingMs,
    totalMs,
    cachedCount,
    uncachedCount,
    torrentsIn,
  } of settledResults) {
    if (serviceResults && serviceResults.length > 0) {
      results.push(...serviceResults);
    }
    if (error instanceof Error) {
      errors.push({ serviceId, error });
    }
    serviceTimings[serviceId] = {
      magnetCheckMs,
      processingMs,
      totalMs,
      cachedCount,
      uncachedCount,
      torrentsIn,
      hasError: !!error,
    };
  }

  return { results, errors, serviceTimings };
}

async function processTorrentsForDebridService(
  torrents: Torrent[],
  service: BuiltinDebridServices[number],
  stremioId: string,
  metadata?: Metadata,
  clientIp?: string,
  checkOwned: boolean = true,
  sharedParsedTitlesMap?: Map<string, ParsedResult>,
  softMatching: boolean = false
): Promise<{
  results: TorrentWithSelectedFile[];
  magnetCheckMs: number;
  processingMs: number;
  totalMs: number;
  cachedCount: number;
  uncachedCount: number;
  torrentsIn: number;
  checkError?: Error;
}> {
  const startTime = Date.now();
  const debridService = getDebridService(
    service.id,
    service.credential,
    clientIp
  );
  if (!isTorrentDebridService(debridService)) {
    logger.warn(
      `Service ${service.id} does not support torrents, skipping torrent processing`
    );
    return {
      results: [],
      magnetCheckMs: 0,
      processingMs: 0,
      totalMs: 0,
      cachedCount: 0,
      uncachedCount: 0,
      torrentsIn: 0,
    };
  }

  // Filter out library items that belong to a different service
  torrents = torrents.filter(
    (t) => !t.library || !t.indexer || t.indexer === service.id
  );

  if (torrents.length === 0) {
    return {
      results: [],
      magnetCheckMs: 0,
      processingMs: 0,
      totalMs: 0,
      cachedCount: 0,
      uncachedCount: 0,
      torrentsIn: 0,
    };
  }

  const results: TorrentWithSelectedFile[] = [];

  // A failed check says nothing about the releases: keep them as not cached,
  // and they still play if the service has them. A bad key or an unpaid
  // account plays nothing, so those still lose every row. FORBIDDEN and
  // TOO_MANY_REQUESTS keep them: a StremThru instance answers 403 or 429 for
  // itself, not for the key.
  let checkError: Error | undefined;
  let magnetCheckResults: DebridDownload[] = [];
  try {
    magnetCheckResults = await debridService.checkMagnets(
      torrents.map((torrent) => torrent.hash),
      stremioId,
      checkOwned
    );
  } catch (error) {
    if (
      !(error instanceof Error) ||
      (error instanceof DebridError &&
        (error.code === 'UNAUTHORIZED' || error.code === 'PAYMENT_REQUIRED'))
    ) {
      throw error;
    }
    delete error.stack;
    logger.error(
      `Could not check cached torrents with ${service.id}, keeping them as not cached:`,
      error
    );
    checkError = error;
  }
  const magnetCheckMs = Date.now() - startTime;
  const magnetCheckTime = getTimeTakenSincePoint(startTime);
  logger.debug(`Retrieved magnet status from debrid`, {
    service: debridService.serviceName,
    magnetCount: torrents.length,
    cached: magnetCheckResults.filter((r) => r.status === 'cached').length,
    time: magnetCheckTime,
  });

  // Parse titles and validate
  let parsedTitlesMap: Map<string, ParsedResult>;
  if (sharedParsedTitlesMap) {
    parsedTitlesMap = sharedParsedTitlesMap;
  } else {
    parsedTitlesMap = new Map<string, ParsedResult>();
    for (const torrent of torrents) {
      const key = torrent.title ?? '';
      if (!parsedTitlesMap.has(key)) {
        parsedTitlesMap.set(key, parseTorrentTitleCached(key));
      }
    }
  }

  // Build O(1) hash lookup
  const magnetCheckMap = new Map<string, DebridDownload>();
  for (const result of magnetCheckResults) {
    if (result.hash) magnetCheckMap.set(result.hash, result);
  }

  const normTitles: Set<string> | null = metadata?.titles?.length
    ? new Set(metadata.titles.map(normaliseTitle))
    : null;

  // Filter torrents that pass validation checks
  let filteredFailed = 0,
    filteredTitle = 0,
    filteredSeason = 0,
    filteredEpisode = 0;
  const validTorrents: {
    torrent: Torrent;
    magnetCheckResult: DebridDownload | undefined;
    parsedTitle: ParsedResult;
  }[] = [];
  for (let torrent of torrents) {
    const magnetCheckResult = magnetCheckMap.get(torrent.hash);
    if (magnetCheckResult?.status === 'failed') {
      filteredFailed++;
      continue;
    }
    const parsedTorrent = parsedTitlesMap.get(
      torrent.title ?? magnetCheckResult?.name ?? ''
    );

    if (metadata && parsedTorrent) {
      const failure = getValidationFailure(
        torrent.title ?? magnetCheckResult?.name,
        parsedTorrent,
        metadata,
        torrent.confirmed,
        normTitles,
        torrent.age,
        softMatching
      );
      if (failure && 'unconfirmed' in failure) {
        torrent = { ...torrent, unconfirmed: failure.unconfirmed };
      } else if (failure?.drop === 'country' || failure?.drop === 'title') {
        filteredTitle++;
        continue;
      } else if (failure?.drop === 'season') {
        filteredSeason++;
        continue;
      } else if (failure?.drop === 'episode') {
        filteredEpisode++;
        continue;
      }
    }

    if (hasTooManySelectableFiles(magnetCheckResult?.files)) {
      logger.debug(`Skipping torrent with too many files to select from`, {
        service: service.id,
        torrent: torrent.title,
        files: magnetCheckResult?.files?.length,
      });
      continue;
    }

    validTorrents.push({
      torrent,
      magnetCheckResult,
      parsedTitle: parsedTorrent!,
    });
  }

  // Parse files only for valid torrents
  const allFileStrings: string[] = [];
  for (const { magnetCheckResult } of validTorrents) {
    if (magnetCheckResult?.files && Array.isArray(magnetCheckResult.files)) {
      for (const file of magnetCheckResult.files) {
        if (isNotVideoFile(file)) continue;
        allFileStrings.push(file.name ?? '');
      }
    }
  }

  const parsedFiles = await parseFileNames(allFileStrings);

  for (const [title, parsed] of parsedTitlesMap.entries()) {
    parsedFiles.set(title, parsed);
  }

  logger.debug(`Parsed file strings for debrid`, {
    service: service.id,
    validTorrents: validTorrents.length,
    totalFileStrings: allFileStrings.length,
  });

  for (let i = 0; i < validTorrents.length; i++) {
    const { torrent, magnetCheckResult, parsedTitle } = validTorrents[i];
    let file: DebridFile | undefined;

    file = magnetCheckResult
      ? await selectFileInTorrentOrNZB(
          torrent,
          magnetCheckResult,
          parsedFiles,
          metadata,
          {
            useLevenshteinMatching: false,
            skipSeasonEpisodeCheck: torrent.confirmed,
          }
        )
      : { name: torrent.title, size: torrent.size, index: -1 };

    if (file) {
      const parsedMediaInfo = mergeParsedMediaInfos(
        torrent.parsedMediaInfo,
        parseMediaInfo(file.mediaInfo)
      );

      results.push({
        ...torrent,
        title: torrent.title ?? magnetCheckResult?.name,
        size: magnetCheckResult?.size || torrent.size,
        indexer: torrent.library ? undefined : torrent.indexer,
        file,
        parsedMediaInfo,
        service: {
          id: service.id,
          // The account lists queued and stalled items too, so it is not proof.
          cached:
            magnetCheckResult?.status === 'cached' || torrent.library === true,
          library: (magnetCheckResult?.library || torrent.library) === true,
        },
      });
    }
  }

  logger.debug(`Finished processing of torrents`, {
    service: service.id,
    torrents: torrents.length,
    validTorrents: validTorrents.length,
    finalTorrents: results.length,
    totalTime: getTimeTakenSincePoint(startTime),
    checkTime: magnetCheckTime,
  });

  const totalMs = Date.now() - startTime;
  const cachedCount = results.filter((r) => r.service?.cached === true).length;
  const uncachedCount = results.filter(
    (r) => r.service?.cached === false
  ).length;
  return {
    results,
    magnetCheckMs,
    processingMs: totalMs - magnetCheckMs,
    totalMs,
    cachedCount,
    uncachedCount,
    torrentsIn: torrents.length,
    checkError,
  };
}

export async function processTorrentsForP2P(
  torrents: Torrent[],
  metadata?: Metadata,
  softMatching: boolean = false
): Promise<TorrentWithSelectedFile[]> {
  const results: TorrentWithSelectedFile[] = [];

  // Parse only torrent titles and perform validation checks
  const parsedTitlesMap = new Map<string, ParsedResult>();
  for (const torrent of torrents) {
    const key = torrent.title ?? '';
    if (!parsedTitlesMap.has(key)) {
      parsedTitlesMap.set(key, parseTorrentTitleCached(key));
    }
  }
  const normTitles: Set<string> | null = metadata?.titles?.length
    ? new Set(metadata.titles.map(normaliseTitle))
    : null;

  // Filter torrents that pass validation checks
  const validTorrents: Torrent[] = [];
  for (let torrent of torrents) {
    const parsedTorrent = parsedTitlesMap.get(torrent.title ?? '');
    const failure =
      metadata && parsedTorrent
        ? getValidationFailure(
            torrent.title,
            parsedTorrent,
            metadata,
            torrent.confirmed,
            normTitles,
            torrent.age,
            softMatching
          )
        : null;
    if (failure && 'drop' in failure) {
      continue;
    }
    if (failure) {
      torrent = { ...torrent, unconfirmed: failure.unconfirmed };
    }
    if (hasTooManySelectableFiles(torrent.files)) {
      logger.debug(`Skipping torrent with too many files to select from`, {
        torrent: torrent.title,
        files: torrent.files?.length,
      });
      continue;
    }
    validTorrents.push(torrent);
  }

  // Parse files only for valid torrents
  const allFileStrings: string[] = [];
  for (const torrent of validTorrents) {
    for (const file of torrent.files ?? []) {
      if (isNotVideoFile(file)) continue;
      allFileStrings.push(file.name ?? '');
    }
  }

  const parsedFiles = await parseFileNames(allFileStrings);
  for (const [title, parsed] of parsedTitlesMap.entries()) {
    parsedFiles.set(title, parsed);
  }

  for (const torrent of validTorrents) {
    // Without a file list (a magnet only) the client picks the file itself.
    const file: DebridFile | undefined = torrent.files?.length
      ? await selectFileInTorrentOrNZB(
          torrent,
          {
            id: 'p2p',
            name: torrent.title,
            private: torrent.private,
            size: torrent.size,
            status: 'downloaded',
            files: torrent.files,
          },
          parsedFiles,
          metadata,
          {
            useLevenshteinMatching: false,
            skipSeasonEpisodeCheck: torrent.confirmed,
          }
        )
      : { name: torrent.title, size: torrent.size };

    if (file) {
      results.push({
        ...torrent,
        file,
      });
    }
  }

  return results;
}

export async function processNZBs(
  nzbs: NZB[],
  debridServices: BuiltinDebridServices,
  stremioId: string,
  metadata?: Metadata,
  clientIp?: string,
  checkOwned: boolean = true,
  softMatching: boolean = false
): Promise<{
  results: NZBWithSelectedFile[];
  errors: { serviceId: BuiltinServiceId; error: Error }[];
}> {
  if (nzbs.length === 0) {
    return { results: [], errors: [] };
  }
  const results: NZBWithSelectedFile[] = [];
  const errors: { serviceId: BuiltinServiceId; error: Error }[] = [];

  // Pre-compute NZB title parsing once, shared across all parallel service calls.
  const sharedParsedNzbTitlesMap = new Map<string, ParsedResult>();
  for (const n of nzbs) {
    const key = n.title ?? '';
    if (!sharedParsedNzbTitlesMap.has(key)) {
      sharedParsedNzbTitlesMap.set(key, parseTorrentTitleCached(key));
    }
  }

  const servicePromises = debridServices.map(async (service) => {
    try {
      const serviceResults = await processNZBsForDebridService(
        nzbs,
        service,
        stremioId,
        metadata,
        clientIp,
        checkOwned,
        sharedParsedNzbTitlesMap,
        softMatching
      );
      return { serviceId: service.id, results: serviceResults, error: null };
    } catch (error) {
      if (error instanceof Error && error.stack) {
        delete error.stack;
      }
      logger.error(`Error processing NZBs for ${service.id}:`, error);
      return { serviceId: service.id, results: [], error };
    }
  });

  const settledResults = await Promise.all(servicePromises);

  for (const { results: serviceResults, error, serviceId } of settledResults) {
    if (serviceResults && serviceResults.length > 0) {
      results.push(...serviceResults);
    }
    if (error instanceof Error) {
      errors.push({ serviceId, error });
    }
  }

  return { results, errors };
}

async function processNZBsForDebridService(
  nzbs: NZB[],
  service: BuiltinDebridServices[number],
  stremioId: string,
  metadata?: Metadata,
  clientIp?: string,
  checkOwned: boolean = true,
  sharedParsedTitlesMap?: Map<string, ParsedResult>,
  softMatching: boolean = false
): Promise<NZBWithSelectedFile[]> {
  const startTime = Date.now();
  const debridService = getDebridService(
    service.id,
    service.credential,
    clientIp
  );
  if (!isUsenetDebridService(debridService)) {
    logger.warn(
      `Service ${service.id} does not support usenet, skipping NZB processing`
    );
    return [];
  }

  nzbs = nzbs.filter(
    (n) => !n.library || !n.indexer || n.indexer === service.id
  );

  if (nzbs.length === 0) {
    return [];
  }

  const results: NZBWithSelectedFile[] = [];

  // A service checks the hash of the URL it is sent, which can be our NZB
  // proxy's rather than the one behind it. TorBox hashes it without cleaning.
  if (service.id !== constants.AIOSTREAMS_SERVICE) {
    nzbs = nzbs.map((nzb) =>
      nzb.nzb
        ? {
            ...nzb,
            hash:
              service.id === 'torbox'
                ? hashNzbUrl(nzb.nzb, false)
                : sentNzbHash(nzb.nzb),
          }
        : nzb
    );
  }

  const nzbCheckResults = await debridService.checkNzbs(
    nzbs.map((nzb) => ({ name: nzb.title, hash: nzb.hash })),
    checkOwned
  );

  logger.debug(`Retrieved NZB status from debrid`, {
    service: debridService.serviceName,
    nzbCount: nzbs.length,
    timeTaken: getTimeTakenSincePoint(startTime),
  });

  // Parse NZB titles and validate
  let parsedTitlesMap: Map<string, ParsedResult>;
  if (sharedParsedTitlesMap) {
    parsedTitlesMap = sharedParsedTitlesMap;
  } else {
    parsedTitlesMap = new Map<string, ParsedResult>();
    for (const nzb of nzbs) {
      const key = nzb.title ?? '';
      if (!parsedTitlesMap.has(key)) {
        parsedTitlesMap.set(key, parseTorrentTitleCached(key));
      }
    }
  }

  const nzbCheckMap = new Map<string, DebridDownload>();
  for (const result of nzbCheckResults) {
    if (result.hash) nzbCheckMap.set(result.hash, result);
  }

  const normTitles: Set<string> | null = metadata?.titles?.length
    ? new Set(metadata.titles.map(normaliseTitle))
    : null;

  // Filter NZBs that pass validation checks
  const validNZBs: {
    nzb: NZB;
    nzbCheckResult: DebridDownload | undefined;
    parsedTitle: ParsedResult;
  }[] = [];
  for (let nzb of nzbs) {
    const nzbCheckResult = nzbCheckMap.get(nzb.hash ?? '');
    if (nzbCheckResult?.status === 'failed') {
      logger.debug(`Skipping NZB as its status is failed`, {
        service: service.id,
        nzb: nzb.title,
      });
      continue;
    }
    const parsedNzb = parsedTitlesMap.get(
      nzb.title ?? nzbCheckResult?.name ?? ''
    );

    if (metadata && parsedNzb) {
      const failure = getValidationFailure(
        nzb.title ?? nzbCheckResult?.name,
        parsedNzb,
        metadata,
        nzb.confirmed,
        normTitles,
        nzb.age,
        softMatching
      );
      if (failure && 'drop' in failure) {
        continue;
      }
      if (failure) {
        nzb = { ...nzb, unconfirmed: failure.unconfirmed };
      }
    }

    if (hasTooManySelectableFiles(nzbCheckResult?.files)) {
      logger.debug(`Skipping NZB with too many files to select from`, {
        service: service.id,
        nzb: nzb.title,
        files: nzbCheckResult?.files?.length,
      });
      continue;
    }

    validNZBs.push({ nzb, nzbCheckResult, parsedTitle: parsedNzb! });
  }

  // Parse files only for valid NZBs
  const allFileStrings: string[] = [];
  for (const { nzbCheckResult } of validNZBs) {
    if (nzbCheckResult?.files && Array.isArray(nzbCheckResult.files)) {
      for (const file of nzbCheckResult.files) {
        if (isNotVideoFile(file)) continue;
        allFileStrings.push(file.name ?? '');
      }
    }
  }

  const parsedFiles = await parseFileNames(allFileStrings);

  for (const [title, parsed] of parsedTitlesMap.entries()) {
    parsedFiles.set(title, parsed);
  }

  for (const { nzb, nzbCheckResult } of validNZBs) {
    let file: DebridFile | undefined;

    file = nzbCheckResult
      ? await selectFileInTorrentOrNZB(
          nzb,
          nzbCheckResult,
          parsedFiles,
          metadata,
          {
            useLevenshteinMatching: false,
            skipSeasonEpisodeCheck: nzb.confirmed,
          }
        )
      : { name: nzb.title, size: nzb.size, index: -1 };

    if (file) {
      results.push({
        ...nzb,
        title: nzb.title ?? nzbCheckResult?.name,
        size: nzbCheckResult?.size || nzb.size,
        indexer: nzb.library ? undefined : nzb.indexer,
        file,
        parsedMediaInfo: mergeParsedMediaInfos(
          nzb.parsedMediaInfo,
          parseMediaInfo(file.mediaInfo)
        ),
        service: {
          id: service.id,
          cached: nzbCheckResult?.status === 'cached' || nzb.library === true,
          library: (nzbCheckResult?.library || nzb.library) === true,
        },
      });
    }
  }

  logger.debug(`Finished processing of NZBs`, {
    service: service.id,
    nzbs: nzbs.length,
    validNzbs: validNZBs.length,
    finalNzbs: results.length,
    totalTime: getTimeTakenSincePoint(startTime),
  });

  return results;
}
