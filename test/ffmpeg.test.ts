import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DOWNLOAD_DIR, FFMPEG_STATIC_RELEASE, MIN_BINARY_BYTES, FfmpegResolver,
  cachePathFor, downloadUrlFor, targetFor,
} from '../lib/ffmpeg.js';

const linuxArm64 = { platform: 'linux', arch: 'arm64' };

/** A scratch `/userdata/bin` for one test, removed afterwards. */
function scratch(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'homey-eufy-ffmpeg-'));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * A resolver whose probe answers "runs" for the downloaded build only once it is actually on disk —
 * or never, for a host that will not exec — so behaviour is tested without depending on whether the
 * machine running the tests can run the fake it is handed.
 */
function resolver(
  dir: string,
  opts: { runs?: boolean; cloud?: boolean; host?: { platform: string; arch: string }; fetchFile?: (url: string, dest: string) => Promise<void> } = {},
) {
  const errors: string[] = [];
  const logs: string[] = [];
  const urls: string[] = [];
  const host = opts.host ?? linuxArm64;
  const dest = cachePathFor(host, dir);
  const r = new FfmpegResolver({
    log: (...args) => void logs.push(args.join(' ')),
    error: (...args) => void errors.push(args.join(' ')),
    cloud: opts.cloud,
    host,
    dir,
    probe: (binary) => (opts.runs ?? true) && binary === dest && existsSync(binary),
    fetchFile: async (url, tmp) => {
      urls.push(url);
      await (opts.fetchFile ?? fakeDownload(MIN_BINARY_BYTES))(url, tmp);
    },
  });
  return { r, dest, errors, logs, urls };
}

/** A stand-in downloader that writes `bytes` of nothing where the real one would unpack a binary. */
const fakeDownload = (bytes: number) => async (_url: string, dest: string): Promise<void> => {
  writeFileSync(dest, Buffer.alloc(bytes));
};

test('the build is picked by OS and architecture, and only where one is published', () => {
  // Homey Pro 2023 and 2019, the two SKUs, plus the self-hosted usual suspects.
  for (const [platform, arch] of [
    ['linux', 'arm64'], ['linux', 'arm'], ['linux', 'x64'], ['linux', 'ia32'],
    ['darwin', 'arm64'], ['darwin', 'x64'], ['win32', 'x64'],
  ] as const) {
    assert.deepEqual(targetFor({ platform, arch }), { platform, arch }, `${platform}/${arch}`);
  }
  // Not in the pinned release — checked against its asset list, not assumed.
  for (const [platform, arch] of [
    ['win32', 'ia32'], ['freebsd', 'x64'], ['linux', 'riscv64'], ['sunos', 'x64'],
  ] as const) {
    assert.equal(targetFor({ platform, arch }), null, `${platform}/${arch}`);
  }
});

test('the download URL and the cached name are derived from the target', () => {
  assert.equal(
    downloadUrlFor(linuxArm64),
    `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_STATIC_RELEASE}/ffmpeg-linux-arm64.gz`,
  );
  assert.equal(cachePathFor({ platform: 'linux', arch: 'x64' }), join(DOWNLOAD_DIR, 'ffmpeg-linux-x64'));
  assert.equal(cachePathFor({ platform: 'win32', arch: 'x64' }), join(DOWNLOAD_DIR, 'ffmpeg-win32-x64.exe'));
  assert.equal(cachePathFor(linuxArm64, '/elsewhere'), '/elsewhere/ffmpeg-linux-arm64');
  assert.match(cachePathFor(linuxArm64), /^\/userdata\/bin\//, 'under the one writable, update-surviving dir');
});

test('a fetched build lands under the download dir, executable, and is answered once it runs', async () => {
  const { dir, done } = scratch();
  try {
    const { r, dest, logs, urls } = resolver(dir);
    assert.equal(r.cached(), undefined, 'nothing there before the fetch');
    assert.equal(await r.fetch(), dest);
    assert.deepEqual(urls, [downloadUrlFor(linuxArm64)]);
    assert.ok(existsSync(dest), 'the binary is at its final name');
    assert.deepEqual(readdirSync(dir), ['ffmpeg-linux-arm64'], 'no .part left behind');
    if (process.platform !== 'win32') {
      assert.equal(statSync(dest).mode & 0o755, 0o755, 'marked executable');
    }
    assert.equal(r.cached(), dest, 'and found by the no-network path from now on');
    assert.match(logs.at(-1)!, /ready at .* executable/);
  } finally {
    done();
  }
});

test('a build already on disk is answered without fetching again', async () => {
  const { dir, done } = scratch();
  try {
    const first = resolver(dir);
    await first.r.fetch();
    const again = resolver(dir);
    assert.equal(again.r.cached(), again.dest);
    assert.equal(await again.r.fetch(), again.dest);
    assert.deepEqual(again.urls, [], 'the bytes are already here');
  } finally {
    done();
  }
});

test('a host that will not run the download keeps the file and never fetches the same bytes again', async () => {
  const { dir, done } = scratch();
  try {
    // The Homey Pro case: a good binary, and execve says no. Nothing is persisted but the file.
    const first = resolver(dir, { runs: false });
    assert.equal(await first.r.fetch(), undefined);
    assert.equal(first.urls.length, 1);
    assert.match(first.errors[0]!, /landed but probe said no/);
    assert.match(first.errors[0]!, /Not fetching the same bytes again/);
    assert.ok(existsSync(first.dest), 'kept, as the memory that this was tried');

    const later = resolver(dir, { runs: false });
    assert.equal(later.r.cached(), undefined);
    assert.equal(await later.r.fetch(), undefined);
    assert.deepEqual(later.urls, [], 'a second copy cannot be more runnable than the first');
    assert.match(later.errors[0]!, /was fetched by an earlier start and probe said no/);
  } finally {
    done();
  }
});

test('a transfer that produced no binary is removed, so the next start tries again', async () => {
  const { dir, done } = scratch();
  try {
    const { r, errors } = resolver(dir, { fetchFile: fakeDownload(512) });
    assert.equal(await r.fetch(), undefined);
    assert.match(errors[0]!, /512 bytes/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(readdirSync(dir), [], 'nothing left for the next start to trip over');
  } finally {
    done();
  }
});

test('a download that fails leaves nothing behind and answers nothing', async () => {
  const { dir, done } = scratch();
  try {
    const { r, errors } = resolver(dir, {
      fetchFile: async () => {
        throw new Error('ENOTFOUND github.com');
      },
    });
    assert.equal(await r.fetch(), undefined);
    assert.match(errors[0]!, /download failed/);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    done();
  }
});

test('a host with no published build resolves nothing and fetches nothing', async () => {
  const { dir, done } = scratch();
  try {
    const { r, logs, urls } = resolver(dir, { host: { platform: 'freebsd', arch: 'x64' } });
    assert.equal(r.cached(), undefined);
    assert.equal(await r.fetch(), undefined);
    assert.deepEqual(urls, []);
    assert.match(logs[0]!, /no published build for freebsd\/x64/);
  } finally {
    done();
  }
});

test('Homey Cloud resolves nothing, probes nothing and fetches nothing', async () => {
  const { dir, done } = scratch();
  try {
    let probed = 0;
    let fetched = 0;
    mkdirSync(dir, { recursive: true });
    const r = new FfmpegResolver({
      log: () => {},
      error: () => {},
      cloud: true,
      host: linuxArm64,
      dir,
      probe: () => {
        probed += 1;
        return true;
      },
      fetchFile: async () => void (fetched += 1),
    });
    assert.equal(r.cached(), undefined);
    assert.equal(await r.fetch(), undefined);
    assert.equal(probed, 0, 'the sandbox will not spawn, so nothing should try');
    assert.equal(fetched, 0, 'and nothing should be downloaded for it');
  } finally {
    done();
  }
});
