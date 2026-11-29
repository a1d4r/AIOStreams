import { createLogger } from '../utils/index.js';

const logger = createLogger('debrid:stremthru');

/**
 * Several StremThru instances may be configured for one role; the first is the
 * primary. Which one is used is decided by a probe that carries nothing of the
 * user's, never by how a user's own request went: a bad token, a slow store or
 * a reset connection of one request must not move everyone to the spare.
 *
 * A probe that answered is trusted for UP_FOR_MS; an instance whose probe
 * failed is passed over for DOWN_FOR_MS and then probed again, so the primary
 * is picked back up on its own. The marks live in this process only and are
 * kept per role: an instance may serve Torz while its store API is closed.
 */
export const DOWN_FOR_MS = 5 * 60_000;
export const UP_FOR_MS = 60_000;
const PROBE_TIMEOUT_MS = 3000;

export type StremThruRole = 'store' | 'torz';

const downUntil = new Map<string, number>();
const probes = new Map<string, { alive: Promise<boolean>; until: number }>();

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

function isDown(role: StremThruRole, url: string): boolean {
  return (downUntil.get(`${role} ${url}`) ?? 0) > Date.now();
}

/** Forget every mark and probe (tests). */
export function resetStremThruInstances(): void {
  downUntil.clear();
  probes.clear();
}

/**
 * The store API without a store or a token: a live StremThru answers JSON (400
 * "missing store"), a dead one or a proxy in front of a closed API answers
 * text or HTML ("404 page not found", "Forbidden") or nothing.
 */
export const storeProbeUrl = (url: string) =>
  new URL('/v0/store/user', url).toString();

/** Whether `probeUrl` answers JSON; with `okOnly`, a 2xx at that. */
function probe(probeUrl: string, okOnly: boolean): Promise<boolean> {
  const cached = probes.get(probeUrl);
  if (cached && cached.until > Date.now()) return cached.alive;
  const alive = fetch(probeUrl, {
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  })
    .then((res) => {
      void res.body?.cancel().catch(() => undefined);
      const json = (res.headers.get('content-type') ?? '').includes('json');
      return json && (res.ok || !okOnly);
    })
    .catch(() => false);
  probes.set(probeUrl, { alive, until: Date.now() + UP_FOR_MS });
  return alive;
}

/** Have the instance probed again by the next request: a call to it has just failed. */
export function suspectInstance(probeUrl: string): void {
  probes.delete(probeUrl);
}

/**
 * The first instance that is alive, the primary when none is: the error is
 * then the same as with a single instance, and nothing is probed until a mark
 * runs out. A single instance is never probed.
 */
export async function pickInstance(
  role: StremThruRole,
  urls: string[],
  probeUrl: (url: string) => string
): Promise<string> {
  if (urls.length < 2) return urls[0];
  for (const url of urls) {
    if (isDown(role, url)) continue;
    if (await probe(probeUrl(url), role === 'torz')) return url;
    logger.warn({ instance: host(url), role }, 'StremThru instance is down');
    downUntil.set(`${role} ${url}`, Date.now() + DOWN_FOR_MS);
  }
  return urls[0];
}

/** What to tell the user while the primary is passed over; undefined otherwise. */
export function failoverNotice(
  role: StremThruRole,
  urls: string[]
): string | undefined {
  if (!urls[0] || !isDown(role, urls[0])) return undefined;
  const used = urls.find((url) => !isDown(role, url));
  return used
    ? `StremThru ${host(urls[0])} is down, using ${host(used)}`
    : undefined;
}
