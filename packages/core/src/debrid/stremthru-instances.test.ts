import {
  before,
  beforeEach,
  describe,
  it,
  mock,
  type TestContext,
} from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; the debrid services import each other.
import '../index.js';
import { StremThruService } from './stremthru.js';
import { DebridError } from './base.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import {
  DOWN_FOR_MS,
  UP_FOR_MS,
  failoverNotice,
  pickInstance,
  resetStremThruInstances,
  storeProbeUrl,
} from './stremthru-instances.js';

const A = 'https://a.test';
const B = 'https://b.test';
const manifest = (url: string) => `${url}/stremio/torz/manifest.json`;
const NOTICE = 'StremThru a.test is down, using b.test';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const text = (status: number, body: string) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain' } });
const refused = () => Promise.reject(new TypeError('fetch failed'));

type Answer = (path: string) => Response | Promise<Response>;

/** A live StremThru: the probe gets its 400, a link request gets a link. */
const live: Answer = (path) =>
  path === '/v0/store/user'
    ? json(400, { error: { code: 'BAD_REQUEST', message: 'missing store' } })
    : json(200, { data: { link: 'https://cdn.test/file', id: 'x' } });
/** A proxy with nothing behind it, as stremthru.13377001.xyz on 29.11.2026. */
const dead: Answer = () => text(404, '404 page not found');

/** Answer every request by its host; returns "host path" of each, in order. */
function answer(t: TestContext, byHost: Record<string, Answer>): string[] {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL | string) => {
    const { host, pathname } = new URL(input);
    asked.push(`${host} ${pathname}`);
    return byHost[host](pathname);
  });
  return asked;
}

function service(baseUrl: string | string[], token = 'x'): StremThruService {
  return new StremThruService({
    serviceName: 'torbox',
    stremthru: { baseUrl, store: 'torbox', token },
    capabilities: { torrents: true, usenet: false },
  });
}

before(async () => {
  mock.method(SettingsRepository, 'getAll', async () => []);
  mock.method(SettingsRepository, 'getVersion', async () => 0);
  await settingsStore.initialise();
});
beforeEach(() => resetStremThruInstances());

describe('StremThru store failover', () => {
  it('uses the primary while its probe answers, probing once a minute', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const asked = answer(t, { 'a.test': live, 'b.test': live });
    const st = service([A, B]);
    await st.generateTorrentLink('x');
    await st.generateTorrentLink('x');
    assert.deepEqual(asked, [
      'a.test /v0/store/user',
      'a.test /v0/store/link/generate',
      'a.test /v0/store/link/generate',
    ]);
    assert.equal(failoverNotice('store', [A, B]), undefined);
    t.mock.timers.tick(UP_FOR_MS);
    await st.generateTorrentLink('x');
    assert.equal(asked[3], 'a.test /v0/store/user');
  });

  it('goes through the spare while the primary is down and says so', async (t) => {
    for (const down of [
      dead,
      refused,
      () => text(403, 'Forbidden'),
      () => text(200, '<html>this domain is for sale</html>'),
    ]) {
      resetStremThruInstances();
      t.mock.reset();
      const asked = answer(t, { 'a.test': down, 'b.test': live });
      const st = service([A, B]);
      assert.equal(await st.generateTorrentLink('x'), 'https://cdn.test/file');
      assert.equal(await st.generateTorrentLink('x'), 'https://cdn.test/file');
      assert.deepEqual(asked, [
        'a.test /v0/store/user',
        'b.test /v0/store/user',
        'b.test /v0/store/link/generate',
        'b.test /v0/store/link/generate',
      ]);
      assert.equal(failoverNotice('store', [A, B]), NOTICE);
    }
  });

  it('returns to the primary once the mark runs out', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    let primary = dead;
    answer(t, { 'a.test': (path) => primary(path), 'b.test': live });
    assert.equal(await pickInstance('store', [A, B], storeProbeUrl), B);
    primary = live;
    t.mock.timers.tick(DOWN_FOR_MS - 1);
    assert.equal(await pickInstance('store', [A, B], storeProbeUrl), B);
    assert.equal(failoverNotice('store', [A, B]), NOTICE);
    t.mock.timers.tick(1);
    assert.equal(await pickInstance('store', [A, B], storeProbeUrl), A);
    assert.equal(failoverNotice('store', [A, B]), undefined);
  });

  it("does not move anyone by one user's failed call", async (t) => {
    const asked = answer(t, {
      'a.test': (path) =>
        path === '/v0/store/user'
          ? live(path)
          : json(401, {
              error: { type: 'upstream_error', code: 'UNAUTHORIZED' },
            }),
      'b.test': live,
    });
    await assert.rejects(
      service([A, B]).generateTorrentLink('x'),
      (err) => err instanceof DebridError && err.code === 'UNAUTHORIZED'
    );
    // A token no request can carry: the call fails before it is sent.
    await assert.rejects(service([A, B], 'ab\ncd').generateTorrentLink('x'));
    assert.equal(
      await service([A, B])
        .generateTorrentLink('x')
        .catch(() => 0),
      0
    );
    assert.equal(asked.filter((a) => a.startsWith('b.test')).length, 0);
    assert.equal(failoverNotice('store', [A, B]), undefined);
  });

  it('does not repeat a call on the spare, but has the primary probed again', async (t) => {
    let calls: Answer = () => text(502, '<html>Bad gateway</html>');
    const asked = answer(t, {
      'a.test': (path) =>
        path === '/v0/store/user' ? live(path) : calls(path),
      'b.test': live,
    });
    const st = service([A, B]);
    await assert.rejects(st.addMagnet('magnet:?xt=urn:btih:0'), DebridError);
    assert.deepEqual(asked, [
      'a.test /v0/store/user',
      'a.test /v0/store/magnets',
    ]);
    calls = live;
    await st.generateTorrentLink('x');
    assert.deepEqual(asked.slice(2), [
      'a.test /v0/store/user',
      'a.test /v0/store/link/generate',
    ]);
  });

  it('gives the error of the primary when every instance is down, without probing again', async (t) => {
    const asked = answer(t, { 'a.test': dead, 'b.test': refused });
    const st = service([A, B]);
    await assert.rejects(st.generateTorrentLink('x'), /404 page not found/);
    await assert.rejects(st.generateTorrentLink('x'), /404 page not found/);
    assert.deepEqual(asked, [
      'a.test /v0/store/user',
      'b.test /v0/store/user',
      'a.test /v0/store/link/generate',
      'a.test /v0/store/link/generate',
    ]);
    assert.equal(failoverNotice('store', [A, B]), undefined);
  });

  it('never probes a single instance', async (t) => {
    const asked = answer(t, { 'a.test': dead });
    await assert.rejects(service(A).generateTorrentLink('x'), DebridError);
    assert.deepEqual(asked, ['a.test /v0/store/link/generate']);
    assert.equal(failoverNotice('store', [A]), undefined);
  });

  it('probes once for requests that come together', async (t) => {
    const asked = answer(t, { 'a.test': dead, 'b.test': live });
    const picked = await Promise.all(
      [1, 2, 3, 4, 5].map(() => pickInstance('store', [A, B], storeProbeUrl))
    );
    assert.deepEqual(picked, [B, B, B, B, B]);
    assert.equal(asked.length, 2);
  });
});

describe('StremThru Torz failover', () => {
  it('takes the first instance whose manifest answers, apart from the store role', async (t) => {
    const asked = answer(t, {
      'a.test': dead,
      'b.test': () => json(200, { id: 'torz' }),
    });
    assert.equal(await pickInstance('torz', [A, B], manifest), B);
    assert.equal(await pickInstance('torz', [A, B], manifest), B);
    assert.deepEqual(asked, [
      'a.test /stremio/torz/manifest.json',
      'b.test /stremio/torz/manifest.json',
    ]);
    assert.equal(failoverNotice('torz', [A, B]), NOTICE);
    assert.equal(failoverNotice('store', [A, B]), undefined);
  });

  it('takes a JSON error for a dead manifest and falls back to the primary', async (t) => {
    answer(t, {
      'a.test': () => json(500, { error: {} }),
      'b.test': refused,
    });
    assert.equal(await pickInstance('torz', [A, B], manifest), A);
    assert.equal(failoverNotice('torz', [A, B]), undefined);
  });
});
