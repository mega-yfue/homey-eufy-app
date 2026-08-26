/**
 * Ask a real camera what it encodes, so the snapshot decision is made on evidence.
 *
 * Connects, takes the first keyframe, and prints what `lib/video-profile.ts` reads out of its
 * parameter sets — which is the fact that decides whether a WASM decoder could replace `ffmpeg` for
 * the Snapshot image. Nothing is stored and no image is written; the serial is printed masked, so
 * the output is safe to paste into an issue.
 *
 *   EUFY_EMAIL=… EUFY_PASSWORD=… EUFY_COUNTRY=NL npx tsx tools/probe-video-profile.ts [serial]
 *
 * `EUFY_OPENUDID` overrides the device identity. The default is a constant distinct from the app's
 * and from the phone app's, so repeated runs displace only each other — see lib/identity.ts for why
 * that matters.
 */

import { createInterface } from 'node:readline/promises';
import { EufyMega } from '@mega-yfue/eufy-sdk';
import { encodingOf, type Encoding } from '../lib/video-profile.js';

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

    const wanted = process.argv[2];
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
        console.log(describe(await probe(eufy, camera.sn)));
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

/** Open the live stream just long enough for one keyframe with parameter sets. */
async function probe(eufy: EufyMega, sn: string): Promise<Encoding> {
  const dev = await eufy.getDevice(sn);
  const camera = (dev as unknown as { camera?: () => { live?: () => Promise<LiveHandle> } }).camera?.();
  if (!camera?.live) throw new Error('no live stream on this device');

  const stream = await camera.live();
  return await new Promise<Encoding>((resolve, reject) => {
    const timer = setTimeout(() => done(undefined, new Error('no keyframe within 30s')), TIMEOUT_MS);
    const done = (value?: Encoding, err?: Error): void => {
      clearTimeout(timer);
      try {
        stream.stop();
      } catch {
        /* already stopped */
      }
      if (value) resolve(value);
      else reject(err ?? new Error('no parameter sets'));
    };
    stream.on('error', (err) => done(undefined, err));
    stream.on('video', (frame) => {
      const found = encodingOf(Buffer.from(frame.data));
      if (found) done(found);
    });
  });
}

interface LiveHandle {
  stop(): void;
  on(event: 'video', listener: (frame: { data: Uint8Array }) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

/** One line per camera, ending in the answer the decision actually needs. */
function describe(e: Encoding): string {
  const parts = [e.codec.toUpperCase(), e.profile];
  if (e.level) parts.push(`L${e.level}`);
  if (e.entropy) parts.push(e.entropy);

  const small = e.codec === 'h264' && e.profile.includes('Baseline') && e.entropy !== 'CABAC';
  parts.push(small ? '→ a baseline-only WASM decoder would work' : '→ needs a full decoder (openh264 / ffmpeg)');
  return parts.join('  ');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
