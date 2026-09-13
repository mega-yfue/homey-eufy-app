import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LEGACY_APPS, LegacyApps, detectLegacyApps, parseLegacyStatus } from '../lib/legacy-apps.js';

/** A fetch that answers from a table of URL → response, and records what was asked. */
function fakeFetch(routes: Record<string, { status?: number; body?: unknown }>) {
  const calls: string[] = [];
  const impl = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    const route = routes[url];
    // No entry means nothing is listening there, which is a connection error, not a 404.
    if (!route) throw new Error('ECONNREFUSED');
    const status = route.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => route.body,
    };
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const SECURITY = 'http://127.0.0.1/api/app/com.eufylife.security/installed';
const CLEAN = 'http://127.0.0.1/api/app/com.eufylife.home/installed';

test('the apps this one replaces are the two that existed, and nothing else', () => {
  assert.deepEqual(
    LEGACY_APPS.map((app) => app.id),
    ['com.eufylife.security', 'com.eufylife.home'],
  );
});

test('an app that answers is reported, one that 404s is not', () => {
  return detectLegacyApps({
    fetchImpl: fakeFetch({
      [SECURITY]: { body: { installed: true, id: 'com.eufylife.security', name: 'Eufy Security', version: '3.42.8', devices: 7 } },
      [CLEAN]: { status: 404 },
    }).impl,
  }).then((found) => {
    assert.deepEqual(found, [{ id: 'com.eufylife.security', name: 'Eufy Security', version: '3.42.8', devices: 7 }]);
  });
});

test('a Homey with neither old app answers with an empty list, not an error', async () => {
  const found = await detectLegacyApps({
    fetchImpl: fakeFetch({ [SECURITY]: { status: 404 }, [CLEAN]: { status: 404 } }).impl,
  });
  assert.deepEqual(found, []);
});

test('nothing listening anywhere is still an empty list', async () => {
  // Every address refused. Pairing has to open regardless; the greeting is what is lost, not the flow.
  const found = await detectLegacyApps({ fetchImpl: fakeFetch({}).impl });
  assert.deepEqual(found, []);
});

test("Homey's LAN address is tried when loopback answers nothing", async () => {
  const lan = 'http://192.168.1.10:80/api/app/com.eufylife.home/installed';
  const { impl, calls } = fakeFetch({
    [lan]: { body: { installed: true, name: 'Eufy Clean', version: '2.5.0', devices: 1 } },
  });
  const found = await detectLegacyApps({
    homey: { platform: 'local', cloud: { getLocalAddress: async () => '192.168.1.10:80' } },
    fetchImpl: impl,
  });
  assert.deepEqual(found, [{ id: 'com.eufylife.home', name: 'Eufy Clean', version: '2.5.0', devices: 1 }]);
  assert.ok(calls.includes(SECURITY), 'loopback was never tried');
});

test('the first address that serves anything is the only one used', async () => {
  // A 404 from a working address means "not installed", not "ask somewhere else" — asking the LAN
  // address afterwards would double every probe on the common case of one old app.
  const { impl, calls } = fakeFetch({ [SECURITY]: { status: 404 }, [CLEAN]: { status: 404 } });
  await detectLegacyApps({
    homey: { platform: 'local', cloud: { getLocalAddress: async () => '192.168.1.10:80' } },
    fetchImpl: impl,
  });
  assert.ok(
    calls.every((url) => url.startsWith('http://127.0.0.1')),
    `the LAN address was probed unnecessarily: ${calls.join(', ')}`,
  );
});

test('Homey Cloud is not probed at all', async () => {
  // Homey Cloud has no app Web API and no app-to-app communication, and both old apps declare
  // "platforms": ["local"] — so neither can be installed there and there is nothing to find.
  const { impl, calls } = fakeFetch({ [SECURITY]: { body: { installed: true } } });
  const found = await detectLegacyApps({ homey: { platform: 'cloud' }, fetchImpl: impl });
  assert.deepEqual(found, []);
  assert.deepEqual(calls, []);
});

test('a local address that cannot be read costs loopback nothing', async () => {
  const { impl } = fakeFetch({ [SECURITY]: { body: { installed: true, name: 'Eufy Security' } } });
  const found = await detectLegacyApps({
    homey: {
      platform: 'local',
      cloud: {
        getLocalAddress: async () => {
          throw new Error('nope');
        },
      },
    },
    fetchImpl: impl,
  });
  assert.deepEqual(found, [{ id: 'com.eufylife.security', name: 'Eufy Security' }]);
});

test('a payload wrapped in `result` is read the same as a bare one', () => {
  // Homey has returned app API results both ways depending on firmware.
  const app = { id: 'com.eufylife.home', name: 'Eufy Clean' };
  const bare = parseLegacyStatus(app, { installed: true, name: 'Eufy Clean', version: '2.5.0' });
  const wrapped = parseLegacyStatus(app, { result: { installed: true, name: 'Eufy Clean', version: '2.5.0' } });
  assert.deepEqual(bare, wrapped);
});

test('an app that says it is not installed is believed', () => {
  assert.equal(parseLegacyStatus(LEGACY_APPS[0]!, { installed: false }), null);
});

test('a payload that says nothing recognisable is not an install', () => {
  for (const payload of [null, undefined, 'hello', 42, []]) {
    assert.equal(parseLegacyStatus(LEGACY_APPS[0]!, payload), null, `${JSON.stringify(payload)} was read as installed`);
  }
});

test('reaching the handler is enough — an answer need not repeat that it is installed', () => {
  // Homey only routes to an app it has started, so the response arriving at all is the evidence.
  const status = parseLegacyStatus(LEGACY_APPS[0]!, { id: 'com.eufylife.security', version: '3.42.8' });
  assert.deepEqual(status, { id: 'com.eufylife.security', name: 'Eufy Security', version: '3.42.8' });
});

test('a nonsense device count is dropped rather than shown', () => {
  const app = LEGACY_APPS[0]!;
  assert.equal(parseLegacyStatus(app, { devices: Number.NaN })?.devices, undefined);
  assert.equal(parseLegacyStatus(app, { devices: '12' })?.devices, undefined);
  assert.equal(parseLegacyStatus(app, { devices: -3 })?.devices, 0);
  assert.equal(parseLegacyStatus(app, { devices: 4.7 })?.devices, 4);
});

test('the cache answers without probing again', async () => {
  const { impl, calls } = fakeFetch({ [SECURITY]: { body: { installed: true, name: 'Eufy Security' } }, [CLEAN]: { status: 404 } });
  const apps = new LegacyApps({ fetchImpl: impl, now: () => 1_000 });
  await apps.refresh();
  const before = calls.length;
  await apps.current();
  await apps.current();
  assert.equal(calls.length, before, 'a warm cache was re-probed');
});

test('the cache goes stale, so removing the old app is noticed in the same session', async () => {
  const { impl, calls } = fakeFetch({ [SECURITY]: { status: 404 }, [CLEAN]: { status: 404 } });
  let clock = 0;
  const apps = new LegacyApps({ fetchImpl: impl, now: () => clock });
  await apps.current();
  const before = calls.length;
  clock = 600_000;
  await apps.current();
  assert.ok(calls.length > before, 'a stale cache was never refreshed');
});

test('concurrent callers share one probe', async () => {
  const { impl, calls } = fakeFetch({ [SECURITY]: { status: 404 }, [CLEAN]: { status: 404 } });
  const apps = new LegacyApps({ fetchImpl: impl, now: () => 0 });
  await Promise.all([apps.current(), apps.current(), apps.current()]);
  assert.equal(calls.length, LEGACY_APPS.length, `one probe per app expected, got ${calls.join(', ')}`);
});

test('the route this probes is the one the old apps publish, and no permission is asked for it', () => {
  // The other half of this feature lives in two other repositories (`com.eufylife.security` and
  // `com.eufylife.home`), each serving `GET /installed` declared `"public": true`. The path is
  // pinned here because nothing in this repo would otherwise notice it being changed there.
  assert.match(readFileSync('lib/legacy-apps.ts', 'utf8'), /\/api\/app\/\$\{app\.id\}\/installed/);

  // And the point of a public route: reading it needs no permission. `homey.api.getApiApp()` would
  // need `homey:manager:api`, which every user would have to grant on install for a greeting.
  const manifest = JSON.parse(readFileSync('app.json', 'utf8'));
  assert.deepEqual(manifest.permissions ?? [], [], 'this app now asks for a permission');
});

test('a Homey that never says where it answers does not hold up the probe', async () => {
  // THE PAIRING BUG, as a test. `getLocalAddress()` carries no timeout of its own and this await sat on
  // the path a pair session navigates through: the greeting asks whether an older app is installed, that
  // probe asks for this address, and a call that never settled left the question unanswered — cached as
  // an in-flight promise every later caller then joined, for the life of the process.
  //
  // What it looked like was nothing at all. The pair view's own handlers each still worked, so the
  // country list filled and a country could be chosen; but `showView` had not returned from the
  // greeting, and a session serialises navigation on that handler, so Continue did nothing and no error
  // appeared anywhere.
  const never = new Promise<string>(() => {});
  const started = Date.now();
  const found = await detectLegacyApps({
    homey: { cloud: { getLocalAddress: () => never } } as never,
    fetchImpl: fakeFetch({ [SECURITY]: { status: 404 }, [CLEAN]: { status: 404 } }).impl,
  });
  // Loopback is tried regardless, so abandoning the second address costs nothing but the wait.
  assert.deepEqual(found, []);
  assert.ok(Date.now() - started < 5000, 'the probe waited on an address that never came');
});

test('a Homey that throws instead of answering is the same non-event', async () => {
  const found = await detectLegacyApps({
    homey: {
      cloud: {
        getLocalAddress: () => {
          throw new Error('not supported on this Homey');
        },
      },
    } as never,
    fetchImpl: fakeFetch({ [SECURITY]: { status: 404 }, [CLEAN]: { status: 404 } }).impl,
  });
  assert.deepEqual(found, []);
});
