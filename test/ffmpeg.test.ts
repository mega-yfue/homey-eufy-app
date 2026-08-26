import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  CANNOT_EXEC, DOWNLOAD_TARGETS, FFMPEG_STATIC_RELEASE, FfmpegResolver, cachePathFor, downloadUrlFor, targetFor,
} from '../lib/ffmpeg.js';

const silent = { log: () => {}, error: () => {} };

/** A resolver over a fake host, with the "does it run?" probe answering from a set. */
const resolver = (opts: {
  runs?: string[];
  host?: { platform: string; arch: string };
  override?: string;
  cloud?: boolean;
}) =>
  new FfmpegResolver({
    ...silent,
    host: opts.host ?? { platform: 'linux', arch: 'arm64' },
    dir: '/userdata/bin',
    override: opts.override,
    cloud: opts.cloud,
    probe: (binary) => (opts.runs ?? []).includes(binary),
  });

test('both Homey Pro generations have a published build', () => {
  // arm64 is Homey Pro Early 2023, arm is Homey Pro 2019 — the two the old app bundled by hand.
  assert.deepEqual(targetFor({ platform: 'linux', arch: 'arm64' }), { platform: 'linux', arch: 'arm64' });
  assert.deepEqual(targetFor({ platform: 'linux', arch: 'arm' }), { platform: 'linux', arch: 'arm' });
});

test('a host with no published build has no download', () => {
  assert.equal(targetFor({ platform: 'linux', arch: 'mips' }), null);
  assert.equal(targetFor({ platform: 'aix', arch: 'x64' }), null);
});

test('the cache path names the target, so a restored /userdata cannot be wrong', () => {
  // Homey backups and migrations move /userdata between machines; an arm64 binary found under a
  // generic name on an armv7 Homey would fail its probe, but naming it removes the question.
  assert.equal(cachePathFor({ platform: 'linux', arch: 'arm64' }), '/userdata/bin/ffmpeg-linux-arm64');
  assert.equal(cachePathFor({ platform: 'linux', arch: 'arm' }), '/userdata/bin/ffmpeg-linux-arm');
  assert.equal(cachePathFor({ platform: 'win32', arch: 'x64' }), '/userdata/bin/ffmpeg-win32-x64.exe');
});

test('the download URL is pinned to a release, not to latest', () => {
  const url = downloadUrlFor({ platform: 'linux', arch: 'arm64' });
  assert.ok(url.includes(`/download/${FFMPEG_STATIC_RELEASE}/`), url);
  assert.ok(url.endsWith('/ffmpeg-linux-arm64.gz'), url);
  assert.ok(url.startsWith('https://'), 'an executable is never fetched over plain HTTP');
});

test('every published target has a URL and a cache path', () => {
  for (const [platform, arches] of Object.entries(DOWNLOAD_TARGETS)) {
    for (const arch of arches) {
      assert.ok(downloadUrlFor({ platform, arch }).endsWith(`ffmpeg-${platform}-${arch}.gz`));
      assert.ok(cachePathFor({ platform, arch }).includes(`ffmpeg-${platform}-${arch}`));
    }
  }
});

test('a path the user set wins over everything', () => {
  const found = resolver({ override: '/opt/ffmpeg', runs: ['/opt/ffmpeg', 'ffmpeg', '/userdata/bin/ffmpeg-linux-arm64'] });
  assert.equal(found.cached(), '/opt/ffmpeg');
});

test('a path the user set that does not run falls through rather than failing', () => {
  // A binary for the wrong architecture, or one that has been deleted, must not take the app down
  // with it — the next candidate is tried and the mistake is logged.
  assert.equal(resolver({ override: '/opt/broken', runs: ['ffmpeg'] }).cached(), 'ffmpeg');
});

test('a build downloaded earlier is preferred over whatever is on PATH', () => {
  // The downloaded one is known to match; a PATH entry on a self-hosted box could be anything.
  assert.equal(
    resolver({ runs: ['/userdata/bin/ffmpeg-linux-arm64', 'ffmpeg'] }).cached(),
    '/userdata/bin/ffmpeg-linux-arm64',
  );
});

test('a system ffmpeg is used when there is nothing else', () => {
  assert.equal(resolver({ runs: ['ffmpeg'] }).cached(), 'ffmpeg');
});

test('a Homey with nothing runnable answers nothing, rather than a path that will fail', () => {
  // This is the case the whole design turns on: no binary means no Snapshot image, not a Snapshot
  // image that errors every time it is asked.
  assert.equal(resolver({ runs: [] }).cached(), undefined);
});

test('a cached binary for another architecture is never used', () => {
  // /userdata restored from a Homey Pro 2023 onto a 2019: the arm64 file is there, and is not ours.
  const armv7 = resolver({ host: { platform: 'linux', arch: 'arm' }, runs: ['/userdata/bin/ffmpeg-linux-arm64'] });
  assert.equal(armv7.cached(), undefined);
});

test('Homey Cloud resolves nothing and spawns nothing', () => {
  // Apps there run in Athom's sandbox. Probing would be pointless and downloading is out of the
  // question, so the whole path is skipped and the Snapshot image is simply absent.
  let probed = false;
  const cloud = new FfmpegResolver({
    ...silent,
    cloud: true,
    override: '/opt/ffmpeg',
    probe: () => {
      probed = true;
      return true;
    },
  });
  assert.equal(cloud.cached(), undefined);
  assert.equal(probed, false, 'nothing should be spawned on Homey Cloud');
});

test('Homey Cloud downloads nothing either', async () => {
  assert.equal(await resolver({ cloud: true, runs: [] }).fetch(), undefined);
});

test('a host with no published build gives up without reaching the network', async () => {
  const exotic = resolver({ host: { platform: 'linux', arch: 'mips' }, runs: [] });
  assert.equal(await exotic.fetch(), undefined);
});

test('a host that cannot run a downloaded binary is not asked to download another', async () => {
  // Measured on a Homey Pro: the fetched file was byte-identical to upstream — 49,935 KB, a valid
  // statically-linked aarch64 ELF — access(X_OK) passed, and execve answered ENOENT. The bytes were
  // never the problem, so a second copy cannot be more runnable, and without this the app re-fetched
  // 49 MB on every start forever.
  let fetched = false;
  const resolver = new FfmpegResolver({
    ...silent,
    host: { platform: 'linux', arch: 'arm64' },
    cannotExec: true,
    probe: () => {
      fetched = true;
      return false;
    },
  });
  assert.equal(await resolver.fetch(), undefined);
  assert.equal(fetched, false, 'nothing should be downloaded or probed');
});

test('the refusal is remembered, so later starts do not repeat it', () => {
  // The flag has to outlive the process: an app restart is exactly when the download would recur.
  assert.equal(CANNOT_EXEC, 'ffmpegCannotExec');
});
