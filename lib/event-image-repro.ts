/**
 * A reproduction of the Event image's memory cost, run on a real Homey.
 *
 * A Homey Pro 2026 was killed on "Memory Warning Limit Reached" twice, each time after a burst of
 * doorbell detections, while the off-heap reading climbed 4 → 11 → 17 MB between them. The SDK keeps
 * one retained thumbnail per device, so what grows is downstream of it: the watch that hashes the
 * picture until it changes, and the Homey image a refresh makes the host re-read. This drives exactly
 * that path with a fresh picture per round and nothing else — no Flow trigger fires, no camera is
 * woken, no network is touched — so `get-app-usage` sampled beside it shows whether the path itself
 * moves RSS.
 *
 * Off unless `env.json` names a device. `env.json` is surfaced as `homey.env`, never as the process
 * environment, and it is not committed, so a published build carries none of this.
 *
 * ```json
 * { "EUFY_REPRO_EVENT_IMAGE": "Doorbell", "EUFY_REPRO_ROUNDS": "20", "EUFY_REPRO_INTERVAL_S": "30" }
 * ```
 *
 * | key | meaning | default |
 * | --- | --- | --- |
 * | `EUFY_REPRO_EVENT_IMAGE` | the Homey device name, or the serial, to drive | off |
 * | `EUFY_REPRO_ROUNDS` | detections to simulate | 20 |
 * | `EUFY_REPRO_INTERVAL_S` | seconds between detections | 30 |
 * | `EUFY_REPRO_SETTLE_S` | seconds of idle before the first and after the last, as the baseline | 300 |
 * | `EUFY_REPRO_UPDATE` | `false` hashes each picture without telling Homey to re-read it — the control | `true` |
 */

/** What one run does. */
export interface ReproConfig {
  /** The Homey device name or eufy serial to drive. */
  target: string;
  rounds: number;
  intervalMs: number;
  settleMs: number;
  /** Whether a round ends in a Homey image refresh, or stops at the watch. */
  update: boolean;
}

const DEFAULT_ROUNDS = 20;
const DEFAULT_INTERVAL_S = 30;
const DEFAULT_SETTLE_S = 300;

/**
 * Read a run from `homey.env`, or `undefined` when none is configured.
 *
 * A count that is not an integer at or above its minimum takes its default rather than failing the run: the
 * file is hand-written on a laptop, and a typo should still produce a measurement.
 */
export function reproConfigFrom(env: unknown): ReproConfig | undefined {
  const vars = (env ?? {}) as Record<string, unknown>;
  const target = typeof vars.EUFY_REPRO_EVENT_IMAGE === 'string' ? vars.EUFY_REPRO_EVENT_IMAGE.trim() : '';
  if (!target) return undefined;
  return {
    target,
    rounds: count(vars.EUFY_REPRO_ROUNDS, DEFAULT_ROUNDS, 1),
    intervalMs: count(vars.EUFY_REPRO_INTERVAL_S, DEFAULT_INTERVAL_S, 1) * 1000,
    settleMs: count(vars.EUFY_REPRO_SETTLE_S, DEFAULT_SETTLE_S, 0) * 1000,
    update: String(vars.EUFY_REPRO_UPDATE ?? 'true').trim().toLowerCase() !== 'false',
  };
}

function count(value: unknown, fallback: number, min: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

/** Whether a run names this device, by its Homey name or its serial. Case-insensitive. */
export function reproTargets(config: ReproConfig, name: string, sn: string): boolean {
  const target = config.target.toLowerCase();
  return target === name.trim().toLowerCase() || target === sn.toLowerCase();
}

/**
 * A distinct picture for one round, the size of the one it is made from.
 *
 * A JPEG comment segment (`FF FE`, a two-byte length that counts itself, then the text) is placed
 * straight after the SOI marker, which every decoder skips and every sniff still accepts: the result
 * starts `FF D8 FF` and ends `FF D9` like its base. The round number in the comment changes the hash,
 * so the watch sees a new picture; the copy is a NEW Buffer every time, as a downloaded thumbnail is.
 */
export function variantJpeg(base: Buffer, round: number): Buffer {
  const text = Buffer.from(`eufy-repro ${round}`, 'ascii');
  const segment = Buffer.alloc(4 + text.length);
  segment[0] = 0xff;
  segment[1] = 0xfe;
  segment.writeUInt16BE(2 + text.length, 2);
  text.copy(segment, 4);
  return Buffer.concat([base.subarray(0, 2), segment, base.subarray(2)]);
}

/** The I/O a run needs, injected so a spec runs it without a Homey or real time. */
export interface ReproDeps {
  /** Simulate one detection and resolve once its picture has been taken up (or the wait gave up). */
  fire: (round: number) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  /** Log one line; the memory reading is appended by the caller's logger. */
  mark: (line: string) => void;
}

/**
 * Run the reproduction: a quiet baseline, the detections, then a quiet tail of the same length.
 *
 * The tail is what separates a cost that is held from one that is merely late: memory a round
 * borrowed and gave back has fallen again by the last mark, and memory the path keeps has not.
 */
export async function runRepro(config: ReproConfig, deps: ReproDeps): Promise<void> {
  const mode = config.update ? 'refreshing the Homey image' : 'watch only, no Homey refresh (control)';
  deps.mark(`start: ${config.rounds} rounds every ${config.intervalMs / 1000}s, ${mode}`);
  if (config.settleMs > 0) {
    await deps.sleep(config.settleMs);
    deps.mark('baseline');
  }
  for (let round = 1; round <= config.rounds; round++) {
    await deps.fire(round);
    deps.mark(`round ${round}/${config.rounds}`);
    if (round < config.rounds) await deps.sleep(config.intervalMs);
  }
  if (config.settleMs > 0) {
    await deps.sleep(config.settleMs);
    deps.mark('tail');
  }
  deps.mark('done');
}
