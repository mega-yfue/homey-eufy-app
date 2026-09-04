import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CANNOT_EXEC, DOWNLOAD_DIR, FFMPEG_STATIC_RELEASE, MIN_BINARY_BYTES, FfmpegResolver,
  cachePathFor, downloadUrlFor, targetFor,
} from '../lib/ffmpeg.js';

/**
 * A resolver whose probe answers from a fixed set — so the preference order is tested without
 * depending on whether the machine running the tests has an ffmpeg.
 */
function resolver(
  runnable: string[],
  opts: Omit<ConstructorParameters<typeof FfmpegResolver>[0], 'log' | 'error' | 'probe'> = {},
) {
  const errors: string[] = [];
  const logs: string[] = [];
  const r = new FfmpegResolver({
    log: (...args) => void logs.push(args.join(' ')),
    error: (...args) => void errors.push(args.join(' ')),
    probe: (binary) => runnable.includes(binary),
    ...opts,
  });
  return { r, errors, logs };
}

const linuxArm64 = { platform: 'linux', arch: 'arm64' };

test('a path the user set wins over everything', () => {
  const { r } = resolver(['/opt/ffmpeg', 'ffmpeg'], { override: '/opt/ffmpeg' });
  assert.equal(r.cached(), '/opt/ffmpeg');
});

test('a set path that does not run falls through rather than failing, and says why', () => {
  const { r, errors } = resolver(['ffmpeg'], { override: '/opt/broken' });
  assert.equal(r.cached(), 'ffmpeg');
  // The user pointed at it — a silent fall-through would read as the setting being ignored.
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /\/opt\/broken/);
});

test('a build already downloaded into /userdata is preferred over PATH', () => {
  const downloaded = cachePathFor(linuxArm64);
  const { r } = resolver([downloaded, 'ffmpeg'], { host: linuxArm64 });
  assert.equal(r.cached(), downloaded);
  assert.match(downloaded, /^\/userdata\/bin\/ffmpeg-linux-arm64$/);
});

test('a system ffmpeg is the self-hosted answer', () => {
  const { r } = resolver(['ffmpeg'], { host: linuxArm64 });
  assert.equal(r.cached(), 'ffmpeg');
});

test('a host with nothing runnable answers nothing, rather than a path that will fail', () => {
  const { r } = resolver([], { host: linuxArm64 });
  assert.equal(r.cached(), undefined);
});

test('Homey Cloud resolves nothing, probes nothing and fetches nothing', async () => {
  let probed = 0;
  let fetched = 0;
  const r = new FfmpegResolver({
    log: () => {},
    error: () => {},
    cloud: true,
    host: linuxArm64,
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
});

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
});

/** A scratch `/userdata/bin` for one test, removed afterwards. */
function scratch(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'homey-eufy-ffmpeg-'));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A stand-in downloader that writes `bytes` of nothing where the real one would unpack a binary. */
const fakeDownload = (bytes: number) => async (_url: string, dest: string): Promise<void> => {
  writeFileSync(dest, Buffer.alloc(bytes));
};

test('a fetched build lands under the download dir, executable, and is answered once it runs', async () => {
  const { dir, done } = scratch();
  try {
    const dest = cachePathFor(linuxArm64, dir);
    const urls: string[] = [];
    const errors: string[] = [];
    const logs: string[] = [];
    const r = new FfmpegResolver({
      log: (...args) => void logs.push(args.join(' ')),
      error: (...args) => void errors.push(args.join(' ')),
      host: linuxArm64,
      dir,
      // The downloaded build runs — once it is actually there.
      probe: (binary) => binary === dest && existsSync(binary),
      fetchFile: async (url, tmp) => {
        urls.push(url);
        await fakeDownload(MIN_BINARY_BYTES)(url, tmp);
      },
    });
    assert.equal(r.cached(), undefined, 'nothing there before the fetch');
    assert.equal(await r.fetch(), dest);
    assert.equal(urls[0], downloadUrlFor(linuxArm64));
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

test('a download that lands but will not run is remembered, so no later start fetches it again', async () => {
  const { dir, done } = scratch();
  try {
    let remembered = 0;
    const { r, errors } = resolver([], {
      host: linuxArm64,
      dir,
      fetchFile: fakeDownload(MIN_BINARY_BYTES),
      rememberCannotExec: () => void (remembered += 1),
    });
    assert.equal(await r.fetch(), undefined);
    assert.equal(remembered, 1, 'the host, not the bytes, is the problem');
    assert.match(errors[0]!, /Not fetching again/);
    assert.equal(CANNOT_EXEC, 'ffmpegCannotExec', 'the key the app persists that under');

    let fetched = 0;
    const again = resolver([], {
      host: linuxArm64,
      dir,
      cannotExec: true,
      fetchFile: async () => void (fetched += 1),
    });
    assert.equal(await again.r.fetch(), undefined);
    assert.equal(fetched, 0, 'the same bytes cannot be more runnable the second time');
    assert.match(again.logs[0]!, /not fetching again/);
  } finally {
    done();
  }
});

test('a transfer that produced no binary is removed and not held against the host', async () => {
  const { dir, done } = scratch();
  try {
    let remembered = 0;
    const { r, errors } = resolver([], {
      host: linuxArm64,
      dir,
      fetchFile: fakeDownload(512),
      rememberCannotExec: () => void (remembered += 1),
    });
    assert.equal(await r.fetch(), undefined);
    assert.equal(remembered, 0, 'a bad transfer says nothing about whether the host can exec');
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
    const { r, errors } = resolver([], {
      host: linuxArm64,
      dir,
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

test('a host with no published build fetches nothing', async () => {
  let fetched = 0;
  const { r, logs } = resolver([], {
    host: { platform: 'freebsd', arch: 'x64' },
    fetchFile: async () => void (fetched += 1),
  });
  assert.equal(await r.fetch(), undefined);
  assert.equal(fetched, 0);
  assert.match(logs[0]!, /no published build for freebsd\/x64/);
});
