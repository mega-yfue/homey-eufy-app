/**
 * Strip the DWARF debug info from the Linux builds of the SDK's native WebRTC addon.
 *
 * `node-datachannel`'s musl builds are published with their debug info, about 12 MB each, which the
 * glibc builds do not carry, and every install ships all four (`tools/bundle-native-binaries.ts`).
 * `--strip-debug` drops only the `.debug_*` sections: code, the dynamic symbol table and the Node-API
 * exports are left as they are, so nothing the loader reads changes. Each build must still list
 * every defined dynamic symbol it had, or this fails.
 *
 * `llvm-strip` because one binary handles x64 and arm64 ELF on any host, which GNU strip does not and
 * Apple's strip cannot. Found on PATH, then at the Homebrew `llvm` prefixes. Stripping twice is a
 * no-op, so a build stays stripped across `bundle:native` re-runs.
 *
 *   npm run strip:native              skip with a warning when llvm-strip is missing
 *   npm run strip:native -- --require fail instead (the publish workflow)
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCOPE = join(ROOT, 'node_modules', '@node-datachannel');
const REQUIRE = process.argv.includes('--require');

/** Where an `llvm-strip` may live: PATH first, then Apple Silicon and Intel Homebrew. */
const CANDIDATES = ['llvm-strip', '/opt/homebrew/opt/llvm/bin/llvm-strip', '/usr/local/opt/llvm/bin/llvm-strip'];

/** The first candidate that runs, with the `llvm-nm` beside it. */
function findTools(): { strip: string; nm: string } | undefined {
  for (const strip of CANDIDATES) {
    try {
      execFileSync(strip, ['--version'], { stdio: 'ignore' });
    } catch {
      continue;
    }
    return { strip, nm: strip.includes('/') ? join(dirname(strip), 'llvm-nm') : 'llvm-nm' };
  }
  return undefined;
}

/** The defined dynamic symbols, which are what `require` resolves against. */
const dynamicSymbols = (nm: string, file: string): string =>
  execFileSync(nm, ['-D', '--defined-only', file], { encoding: 'utf8' });

const addons = existsSync(SCOPE)
  ? readdirSync(SCOPE)
      .filter((dir) => dir.startsWith('linux-'))
      .map((dir) => join(SCOPE, dir, 'node_datachannel.node'))
      .filter((file) => existsSync(file))
  : [];
if (!addons.length) {
  console.log('strip-native: no Linux node-datachannel builds installed, nothing to strip.');
  process.exit(0);
}

const tools = findTools();
if (!tools) {
  const message = 'strip-native: llvm-strip not found (apt install llvm, or brew install llvm).';
  if (REQUIRE) throw new Error(message);
  console.warn(`${message} Leaving the builds unstripped.`);
  process.exit(0);
}

const summary = process.env.GITHUB_STEP_SUMMARY;
for (const addon of addons) {
  const before = statSync(addon).size;
  const symbols = dynamicSymbols(tools.nm, addon);
  execFileSync(tools.strip, ['--strip-debug', addon]);
  if (dynamicSymbols(tools.nm, addon) !== symbols) {
    throw new Error(`strip-native: stripping ${addon} changed its dynamic symbol table.`);
  }
  const line = `${addon.slice(ROOT.length + 1)}: ${before} → ${statSync(addon).size} bytes`;
  console.log(`strip-native: ${line}`);
  if (summary) appendFileSync(summary, `${line}\n`);
}
