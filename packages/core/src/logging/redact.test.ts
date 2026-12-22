import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { logSafeKey } from './redact.js';

describe('logSafeKey', () => {
  test("only the host of an addon's URL stays", () => {
    assert.equal(
      logSafeKey(
        'https://comet.example/eyJkZWJyaWQiOiJLRVkifQ==/stream/movie/tt1.json'
      ),
      'https://comet.example/…'
    );
    assert.equal(
      logSafeKey('https://user:KEY@addon.example:8080/x'),
      'https://addon.example:8080/…'
    );
    assert.equal(
      logSafeKey('manifest:https://addon.example?token=KEY'),
      'manifest:https://addon.example/…'
    );
    assert.equal(
      logSafeKey(
        'https://addon.example/realdebrid=KEY|x/a https://b.example/KEY'
      ),
      'https://addon.example/… https://b.example/…'
    );
  });

  test('a key without a URL is left as is', () => {
    const key = 'st:library:torrent:torbox:0f1e';
    assert.equal(logSafeKey(key), key);
  });
});
