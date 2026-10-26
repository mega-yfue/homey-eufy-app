/**
 * Materialise the Linux builds of the SDK's native WebRTC addon into `node_modules`.
 *
 * `node-datachannel` ships its addon as one optional package per platform, and npm installs only the
 * one matching the machine running `npm install`. The Homey CLI copies whatever `node_modules` holds
 * into the build, so an app built on one OS would carry only that OS's addon. Every Homey app runtime
 * is Linux: Homey Pro and Self-Hosted Server (any host OS, inside a Linux container) are glibc on x64
 * or arm64, Homey Cloud is musl. So all four Linux builds ship, unpacked beside the installed one at
 * the exact versions and integrity hashes the lockfile pins, where `node-datachannel`'s loader
 * resolves `@node-datachannel/<platform>-<arch>`.
 *
 * Every other platform gets a manifest-only stub: some npm versions list every optional platform
 * package in `npm ls` whether or not it is on disk, and the Homey CLI's copy fails with ENOENT on any
 * listed folder that is absent. The build npm installed for the machine running this is left intact.
 *
 * Runs as `postinstall`, because every `npm install` prunes the platforms it considers foreign.
 *
 *   npm run bundle:native    re-run by hand
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ADDON = 'node-datachannel';
const BUNDLED_PREFIX = '@node-datachannel/linux-';
const HOST_PREFIX = `@node-datachannel/${process.platform}-${process.arch}`;

type LockEntry = { version?: string; integrity?: string };
type Manifest = { version?: string; optionalDependencies?: Record<string, string> };

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

const addonManifest = join(ROOT, 'node_modules', ADDON, 'package.json');
if (!existsSync(addonManifest)) {
  console.log(`bundle-native: ${ADDON} is not installed, nothing to bundle.`);
  process.exit(0);
}

const lock = readJson<{ packages: Record<string, LockEntry> }>(join(ROOT, 'package-lock.json')).packages;
const platforms = Object.entries(readJson<Manifest>(addonManifest).optionalDependencies ?? {});

/**
 * Runs the npm that is running this script (`npm_execpath` under `npm run`/`postinstall`), so pack
 * resolves through the same registry, cache and proxy configuration as the install itself.
 */
function npm(args: string[], cwd: string): string {
  const cli = process.env.npm_execpath;
  return cli && /\.c?js$/.test(cli)
    ? execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' })
    : execFileSync('npm', args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' });
}

const tmp = mkdtempSync(join(tmpdir(), 'bundle-native-'));
let added = 0;
try {
  for (const [name, version] of platforms) {
    const dest = join(ROOT, 'node_modules', name);
    const installed = existsSync(join(dest, 'package.json')) ? readJson<Manifest>(join(dest, 'package.json')) : null;
    const hasAddon = existsSync(join(dest, 'node_datachannel.node'));

    if (!name.startsWith(BUNDLED_PREFIX)) {
      if (name.startsWith(HOST_PREFIX) || (installed?.version === version && !hasAddon)) continue;
      rmSync(dest, { recursive: true, force: true });
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(dest, 'package.json'), `${JSON.stringify({ name, version }, null, 2)}\n`);
      continue;
    }
    if (installed?.version === version && hasAddon) continue;

    const pinned = lock[`node_modules/${name}`];
    if (pinned?.version !== version || !pinned.integrity) {
      throw new Error(`${name}@${version} is not pinned in package-lock.json — run npm install to refresh the lockfile.`);
    }

    npm(['pack', `${name}@${version}`, '--silent'], tmp);
    const tarball = readdirSync(tmp).find((f) => f.endsWith('.tgz'));
    if (!tarball) throw new Error(`npm pack produced no tarball for ${name}@${version}.`);
    const archive = join(tmp, tarball);

    const [algorithm, expected] = pinned.integrity.split('-', 2) as [string, string];
    const actual = createHash(algorithm).update(readFileSync(archive)).digest('base64');
    if (actual !== expected) throw new Error(`${name}@${version} does not match the lockfile's integrity hash.`);

    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    execFileSync('tar', ['-xzf', archive, '-C', dest, '--strip-components=1']);
    rmSync(archive);
    added++;
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

const bundled = platforms.filter(([name]) => name.startsWith(BUNDLED_PREFIX)).length;
console.log(`bundle-native: ${bundled} Linux ${ADDON} builds present (${added} unpacked), the rest stubbed.`);
