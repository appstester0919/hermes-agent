/**
 * Unit tests for the WhatsApp Web client-version resolver.
 *
 * Regression: Baileys moved to a monorepo, so its hardcoded
 * `src/Defaults/index.ts` URL now 404s. Baileys' own
 * `fetchLatestBaileysVersion` swallows the failure and returns its BUNDLED
 * default version, which is months stale. WhatsApp rejects a stale client
 * version at the WebSocket handshake with HTTP 405, so the bridge spins in a
 * reconnect loop with no QR code and no useful error.
 *
 * `fetchLatestBaileysVersionRobust` must therefore:
 *   - read the version from the current monorepo path,
 *   - fall back to the legacy path when the monorepo path fails,
 *   - fall back to a PINNED RECENT version (never the stale bundle default)
 *     when every URL fails,
 *   - give each URL its own timeout, so a hanging first URL cannot abort the
 *     remaining candidates and force a premature pinned fallback.
 */

import { strict as assert } from 'node:assert';

import {
  fetchLatestBaileysVersionRobust,
  parseBaileysVersionText,
  PINNED_WA_VERSION,
} from './bridge_helpers.js';

const DEFAULTS_SOURCE = `
export const DEFAULT_VERSION = [2, 3000, 1056491763];
export const VERSION = [2, 3000, 1056491763];
const version = [2, 3000, 1056491763];
`;

const STALE_SOURCE = `
const version = [2, 3000, 1035194821];
`;

function fakeFetch(handlers) {
  const calls = [];
  const impl = async (url, opts) => {
    calls.push(url);
    const h = handlers[url];
    if (!h) {
      return { ok: false, status: 404, text: async () => '' };
    }
    if (h.hang) {
      // Never settle unless aborted.
      return new Promise((_resolve, reject) => {
        const signal = opts && opts.signal;
        if (signal) {
          signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        }
      });
    }
    if (h.throw) throw new Error(h.throw);
    return { ok: true, status: 200, text: async () => h.body };
  };
  return { impl, calls };
}

const MONOREPO_URL =
  'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/packages/baileys/src/Defaults/index.ts';
const LEGACY_URL =
  'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts';

const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

// --- parseBaileysVersionText -------------------------------------------------

test('parseBaileysVersionText reads the version tuple', () => {
  assert.deepStrictEqual(
    parseBaileysVersionText(DEFAULTS_SOURCE),
    [2, 3000, 1056491763]
  );
});

test('parseBaileysVersionText returns null when there is no tuple', () => {
  assert.strictEqual(parseBaileysVersionText('export const nothing = 1;'), null);
  assert.strictEqual(parseBaileysVersionText(''), null);
});

// --- resolver ----------------------------------------------------------------

test('resolver prefers the current monorepo path', async () => {
  const { impl, calls } = fakeFetch({
    [MONOREPO_URL]: { body: DEFAULTS_SOURCE },
  });
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    const res = await fetchLatestBaileysVersionRobust();
    assert.deepStrictEqual(res.version, [2, 3000, 1056491763]);
    assert.strictEqual(res.isLatest, true);
    assert.strictEqual(res.source, MONOREPO_URL);
    assert.deepStrictEqual(calls, [MONOREPO_URL]);
  } finally {
    globalThis.fetch = original;
  }
});

test('resolver falls back to the legacy path when the monorepo path 404s', async () => {
  const { impl, calls } = fakeFetch({
    [LEGACY_URL]: { body: DEFAULTS_SOURCE },
  });
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    const res = await fetchLatestBaileysVersionRobust();
    assert.deepStrictEqual(res.version, [2, 3000, 1056491763]);
    assert.strictEqual(res.source, LEGACY_URL);
    assert.deepStrictEqual(calls, [MONOREPO_URL, LEGACY_URL]);
  } finally {
    globalThis.fetch = original;
  }
});

test('resolver never returns the stale bundle default when all URLs fail', async () => {
  const { impl } = fakeFetch({});
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    const res = await fetchLatestBaileysVersionRobust();
    assert.strictEqual(res.source, 'pinned-fallback');
    assert.strictEqual(res.isLatest, false);
    assert.deepStrictEqual(res.version, PINNED_WA_VERSION);
    // The whole point of this resolver: never the months-stale bundle value.
    assert.notDeepStrictEqual(res.version, [2, 3000, 1035194821]);
  } finally {
    globalThis.fetch = original;
  }
});

test('a hanging first URL does not abort the remaining candidates', async () => {
  const { impl, calls } = fakeFetch({
    [MONOREPO_URL]: { hang: true },
    [LEGACY_URL]: { body: DEFAULTS_SOURCE },
  });
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    const res = await fetchLatestBaileysVersionRobust({ timeoutMs: 120 });
    assert.strictEqual(res.source, LEGACY_URL);
    assert.deepStrictEqual(res.version, [2, 3000, 1056491763]);
    assert.deepStrictEqual(calls, [MONOREPO_URL, LEGACY_URL]);
  } finally {
    globalThis.fetch = original;
  }
});

test('a throwing URL is treated as a miss, not a crash', async () => {
  const { impl } = fakeFetch({
    [MONOREPO_URL]: { throw: 'network down' },
    [LEGACY_URL]: { body: DEFAULTS_SOURCE },
  });
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    const res = await fetchLatestBaileysVersionRobust();
    assert.strictEqual(res.source, LEGACY_URL);
  } finally {
    globalThis.fetch = original;
  }
});

test('a stale-looking source file still parses to its own tuple', () => {
  // Guards against the resolver silently "upgrading" a value it read.
  assert.deepStrictEqual(
    parseBaileysVersionText(STALE_SOURCE),
    [2, 3000, 1035194821]
  );
});

// --- runner ------------------------------------------------------------------

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`not ok - ${name}`);
    console.error(`  ${err && err.message}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);
