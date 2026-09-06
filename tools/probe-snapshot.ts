/**
 * Take a snapshot off every camera on an account, the way the app does, and say what happened.
 *
 * This is how the in-process decoder is tested without installing anything on a Homey. It runs the
 * SAME code the app runs — `lib/snapshot.ts`, over `lib/video-profile.ts` — so a picture here means
 * a picture there, and a refusal here is the refusal the app would log.
 *
 *   EUFY_EMAIL=… EUFY_PASSWORD=… EUFY_COUNTRY=NL npx tsx tools/probe-snapshot.ts [serial] [--save DIR]
 *
 * Each camera prints one line: what it encodes, and whether Broadway could decode it and how long it
 * took. Nothing is written unless `--save` is given, because these are pictures of someone's home —
 * with it, a JPEG per camera lands in DIR so the result can actually be LOOKED at, which is the only
 * way to tell a correct decode from a plausible-looking wrong one.
 *
 * Serials are printed masked, so the output is safe to paste into an issue. Saved filenames are
 * masked too.
 *
 * `EUFY_OPENUDID` overrides the device identity. The default is a constant distinct from the app's
 * and from the phone app's, so repeated runs displace only each other — see lib/identity.ts for why
 * that matters.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { EufyMega, type CodedGeometry } from '@mega-yfue/eufy-sdk';
import { type Encoding } from '../lib/video-profile.js';
import { SnapshotDecoder, UnsupportedStreamError, type Still } from '../lib/snapshot.js';

/** A device identity of this probe's own, so a run never displaces the phone app or Homey. */
const OPENUDID = process.env.EUFY_OPENUDID ?? 'homey-eufy-profile-probe';

/** How long to wait for a keyframe carrying parameter sets. A cold camera takes a few seconds. */
const TIMEOUT_MS = 30_000;

/** `T8410P0012345678` → `T8410…5678`, so the output can be pasted anywhere. */
function mask(sn: string): string {
  return sn.length > 9 ? `${sn.slice(0, 5)}…${sn.slice(-4)}` : '(serial)';
}

async function main(): Promise<void> {
  const email = process.env.EUFY_EMAIL;
  const password = process.env.EUFY_PASSWORD;
  const countryCode = process.env.EUFY_COUNTRY;
  if (!email || !password || !countryCode) {
    console.error('Set EUFY_EMAIL, EUFY_PASSWORD and EUFY_COUNTRY (the country the account is registered in).');
    process.exit(2);
  }

  const eufy = new EufyMega({ email, password, countryCode, openudid: OPENUDID });
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    let result = await eufy.login();
    while (result.status !== 'ok') {
      if (result.status === 'captcha') {
        console.log('\neufy asked for a captcha. Save this to a file and open it:\n');
        console.log(result.image.slice(0, 80) + '…  (base64 data URL, truncated)');
        result = await eufy.solveCaptcha((await rl.question('Characters: ')).trim());
      } else if (result.status === '2fa') {
        result = await eufy.submitVerifyCode((await rl.question(`2FA code (sent by ${result.method}): `)).trim());
      } else {
        throw new Error(`sign-in failed: ${JSON.stringify(result)}`);
      }
    }
    console.log('signed in\n');

    await eufy.waitForRealtime({ timeoutMs: 20_000 }).catch(() => undefined);

    const args = process.argv.slice(2);
    const saveAt = args.indexOf('--save');
    const saveDir = saveAt >= 0 ? (args[saveAt + 1] ?? '.') : undefined;
    const wanted = args.find((a) => !a.startsWith('--') && a !== saveDir);
    if (saveDir) mkdirSync(saveDir, { recursive: true });
    const records = await eufy.getDevices();
    const cameras: { sn: string; name: string; model: string }[] = [];
    for (const record of records) {
      const sn = record.sn ?? (record as { device_sn?: string }).device_sn;
      if (!sn || (wanted && sn !== wanted)) continue;
      const dev = await eufy.getDevice(sn).catch(() => undefined);
      if (!dev?.has('camera')) continue;
      const m = dev.describe();
      cameras.push({ sn, name: m.name, model: m.model ?? m.modelName });
    }
    if (!cameras.length) throw new Error(wanted ? `${mask(wanted)} is not a camera on this account` : 'no cameras');

    for (const camera of cameras) {
      process.stdout.write(`${camera.model.padEnd(10)} ${mask(camera.sn)}  `);
      try {
        const result = await probe(eufy, camera.sn);
        console.log(describe(result));
        if (saveDir && result.still) {
          const file = join(saveDir, `${mask(camera.sn).replace('…', '-')}.jpg`);
          writeFileSync(file, result.still.jpeg);
          console.log(`${' '.repeat(12)}saved ${file} — open it: a wrong decode still looks like an image`);
        }
      } catch (err) {
        console.log(`— ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    rl.close();
    await eufy.disconnect().catch(() => undefined);
    await eufy.logout().catch(() => undefined);
  }
}

/** What one camera's stream turned out to be, and what the in-process decoder made of it. */
interface Result {
  encoding?: Encoding;
  /** The two sizes the stream declares — printed because their difference is what the crop exists for. */
  geometry?: CodedGeometry;
  still?: Still;
  /** Milliseconds from the first keyframe to the JPEG. */
  decodeMs?: number;
  refusal?: string;
}

/**
 * Open the live stream, read the profile off the first keyframe, and try to decode it.
 *
 * Deliberately the app's own decoder rather than a copy: the point is to find out what the app will
 * do, and a reimplementation here could pass while the app fails.
 */
async function probe(eufy: EufyMega, sn: string): Promise<Result> {
  const dev = await eufy.getDevice(sn);
  const camera = (dev as unknown as { camera?: () => { live?: () => Promise<LiveHandle> } }).camera?.();
  if (!camera?.live) throw new Error('no live stream on this device');

  const decoder = new SnapshotDecoder();
  const stream = await camera.live();
  const started = Date.now();

  return await new Promise<Result>((resolve, reject) => {
    const timer = setTimeout(() => done(undefined, new Error('no keyframe within 30s')), TIMEOUT_MS);
    const done = (value?: Result, err?: Error): void => {
      clearTimeout(timer);
      try {
        stream.stop();
      } catch {
        /* already stopped */
      }
      if (value) resolve(value);
      else reject(err ?? new Error('nothing decodable'));
    };

    stream.on('error', (err) => done(undefined, err));
    stream.on('video', (frame) => {
      const au = Buffer.from(frame.data);
      try {
        const still = decoder.feed(au);
        if (still) done({ encoding: decoder.encoding, geometry: decoder.geometry, still, decodeMs: Date.now() - started });
      } catch (err) {
        // An unsupported profile is an ANSWER, not a failure — it is exactly what this run is for.
        if (err instanceof UnsupportedStreamError) done({ encoding: err.encoding, refusal: err.message });
        else done(undefined, err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

interface LiveHandle {
  stop(): void;
  on(event: 'video', listener: (frame: { data: Uint8Array }) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

/** One line per camera: what it encodes, and what the app's own decoder made of it. */
function describe(r: Result): string {
  const e = r.encoding;
  const parts = e ? [e.codec.toUpperCase(), e.profile, ...(e.level ? [`L${e.level}`] : []), ...(e.entropy ? [e.entropy] : [])] : ['unknown'];
  const g = r.geometry;
  // Printed side by side on purpose: a camera whose coded size differs from its display size is one
  // where a decoder that does not crop would have shipped the padding, and this is where that shows.
  if (g && (g.coded.width !== g.width || g.coded.height !== g.height)) {
    parts.push(`coded ${g.coded.width}×${g.coded.height} → shown ${g.width}×${g.height}`);
  }
  if (r.still) parts.push(`→ decoded in-process, ${r.still.width}×${r.still.height} in ${r.decodeMs}ms`);
  else parts.push(`→ ffmpeg needed (${r.refusal ?? 'no picture'})`);
  return parts.join('  ');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
