/**
 * Sample the watchdog's own memory reading for this app, on an interval, into a file.
 *
 * `homey api apps get-app-usage --id com.eufy --json` is the number a Homey kills an app on, and the
 * app cannot read it from inside (see docs/investigations/malloc-arenas.md). This polls it from the
 * laptop the Homey CLI is logged in on, so a run of `lib/event-image-repro.ts` — or anything else —
 * can be laid against the RSS it actually cost.
 *
 *   npm run watch:usage                       every 15 s, to app-usage-<timestamp>.jsonl
 *   npm run watch:usage -- 5 run.jsonl        every 5 s, to run.jsonl
 *
 * Each sample is one JSON line, `{ at, usage }`, with the CLI's answer verbatim. The console gets one
 * line per sample with the memory fields found in it, so a staircase is visible while it climbs.
 * Stop it with Ctrl-C.
 */

import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);

const intervalS = Number(process.argv[2] ?? 15);
const file = process.argv[3] ?? `app-usage-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`;

if (!Number.isFinite(intervalS) || intervalS <= 0) {
  console.error(`Not an interval in seconds: ${process.argv[2]}`);
  process.exit(1);
}

/** The memory figures in an answer, by key, at any depth — `rss`, `pss`, `sharedClean` and the like. */
function memoryFields(value: unknown, out: Record<string, number> = {}): Record<string, number> {
  if (!value || typeof value !== 'object') return out;
  for (const [key, inner] of Object.entries(value)) {
    if (typeof inner === 'number' && /rss|pss|shared|private|mem|heap/i.test(key)) out[key] = inner;
    else memoryFields(inner, out);
  }
  return out;
}

/** Bytes as MB; a figure already small enough to be MB is left alone. */
const mb = (n: number): string => (n > 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) : n.toFixed(1));

async function sample(): Promise<void> {
  const at = new Date().toISOString();
  try {
    const { stdout } = await run('npx', ['homey', 'api', 'apps', 'get-app-usage', '--id', 'com.eufy', '--json']);
    const usage = JSON.parse(stdout) as unknown;
    appendFileSync(file, `${JSON.stringify({ at, usage })}\n`);
    const fields = Object.entries(memoryFields(usage)).map(([k, v]) => `${k} ${mb(v)} MB`);
    console.log(`${at}  ${fields.join(', ') || JSON.stringify(usage)}`);
  } catch (err) {
    console.error(`${at}  get-app-usage failed: ${(err as Error).message}`);
  }
}

console.log(`Sampling com.eufy every ${intervalS}s into ${file}`);
await sample();
setInterval(() => void sample(), intervalS * 1000);
