/**
 * Does `CMD_SNAPSHOT` (1028) make a camera produce a JPEG?
 *
 * The open question in [docs/investigations/cmd-snapshot.md](../docs/investigations/cmd-snapshot.md),
 * asked against a real account. It matters more than when that brief was written: a capture that decodes
 * video has to open a live P2P stream first, and on a memory-limited Homey that open costs a ~24 MB glibc
 * arena block permanently — charged even when the profile is then refused and nothing is decoded (see
 * `malloc-arenas.md`). A camera-side JPEG needs no stream and no decoder, so it is the only route to a
 * snapshot that might fit on the hardware most users have.
 *
 *   EUFY_EMAIL=… EUFY_PASSWORD=… EUFY_COUNTRY=NL npx tsx tools/probe-cmd-snapshot.ts [serial] [--save DIR]
 *
 * **A PROBE IS EXPLORATION, NEVER EVIDENCE.** A P2P write is fire-and-forget: a wrong frame looks exactly
 * like a right one, and the SDK's rule is that an unverified wire throws rather than ships. What this can
 * establish is that the id is ACCEPTED (or rejected, by result code) and worth a packet capture; what it
 * cannot establish is the frame shape. If it produces a JPEG, that is a reason to do the capture the
 * brief describes — not a reason to skip it.
 *
 * It sends 1028 only. The PTZ preset route (6097) is deliberately absent: it overwrites a user's preset
 * slot, which is not something a probe should do on someone's camera without being asked for the slot.
 *
 * Serials are printed masked, so the output is safe to paste into an issue.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { EufyMega } from '@mega-yfue/eufy-sdk';
import { memorySuffix } from '../lib/memory.js';

/** A device identity of this probe's own, so a run never displaces the phone app or Homey. */
const OPENUDID = process.env.EUFY_OPENUDID ?? 'homey-eufy-cmd-snapshot-probe';

/** How long to wait for a reply, or for an image frame to arrive after one. */
const REPLY_TIMEOUT_MS = 15_000;
const IMAGE_GRACE_MS = 8_000;

/** `T8410P0012345678` → `T8410…5678`, so the output can be pasted anywhere. */
function mask(sn: string): string {
  return sn.length > 9 ? `${sn.slice(0, 5)}…${sn.slice(-4)}` : '(serial)';
}

/** A JPEG by its own header, rather than by what something claimed it is. */
function isJpeg(buf: Buffer): boolean {
  return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8;
}

/** What one attempt produced. */
interface Attempt {
  how: string;
  reply?: unknown;
  error?: string;
  image?: Buffer;
}

/** The session's `image` event carries a decoded JPEG — the shape CMD_DATABASE_IMAGE replies in. */
interface ImageEvent {
  file: string;
  data: Buffer;
}
interface Session {
  on(event: 'image', listener: (img: ImageEvent) => void): unknown;
  off?(event: 'image', listener: (img: ImageEvent) => void): unknown;
}

async function main(): Promise<void> {
  const email = process.env.EUFY_EMAIL;
  const password = process.env.EUFY_PASSWORD;
  const countryCode = process.env.EUFY_COUNTRY;
  if (!email || !password || !countryCode) {
    console.error('Set EUFY_EMAIL, EUFY_PASSWORD and EUFY_COUNTRY (the country the account is registered in).');
    process.exit(2);
  }

  const args = process.argv.slice(2);
  const saveAt = args.indexOf('--save');
  const saveDir = saveAt >= 0 ? (args[saveAt + 1] ?? '.') : undefined;
  const wanted = args.find((a) => !a.startsWith('--') && a !== saveDir);
  if (saveDir) mkdirSync(saveDir, { recursive: true });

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
    console.log(`signed in${memorySuffix()}\n`);
    await eufy.waitForRealtime({ timeoutMs: 20_000 }).catch(() => undefined);

    const cameras: string[] = [];
    for (const record of await eufy.getDevices()) {
      const sn = record.sn ?? (record as { device_sn?: string }).device_sn;
      if (!sn || (wanted && sn !== wanted)) continue;
      const dev = await eufy.getDevice(sn).catch(() => undefined);
      if (dev?.has('camera')) cameras.push(sn);
    }
    if (!cameras.length) throw new Error(wanted ? `${mask(wanted)} is not a camera on this account` : 'no cameras');

    for (const sn of cameras) {
      console.log(`\n── ${mask(sn)} ──`);
      const before = memorySuffix();
      for (const attempt of await probe(eufy, sn)) {
        report(attempt, sn, saveDir);
      }
      console.log(`  memory before:${before}\n  memory after: ${memorySuffix()}`);
    }

    console.log(
      '\nA result code is the answer even when no image arrives: a CMD_SET_PAYLOAD reply with no JSON' +
        '\nbody is an int32 for the command just sent, and a negative value is a rejection. If nothing' +
        '\nhere produced an image, capture the vendor app taking a snapshot and see whether it sends 1028' +
        '\nat all — that answer closes the question either way. See docs/investigations/cmd-snapshot.md.',
    );
  } finally {
    rl.close();
    await eufy.disconnect().catch(() => undefined);
    await eufy.logout().catch(() => undefined);
  }
}

/** Print one attempt, and save any image it produced. */
function report(attempt: Attempt, sn: string, saveDir?: string): void {
  const { how, reply, error, image } = attempt;
  if (error) {
    console.log(`  ${how.padEnd(28)} → ${error}`);
    return;
  }
  const parts: string[] = [];
  if (reply !== undefined) parts.push(`reply ${JSON.stringify(reply).slice(0, 200)}`);
  if (image) parts.push(isJpeg(image) ? `IMAGE: ${image.length} bytes, JPEG` : `image: ${image.length} bytes, NOT a JPEG`);
  console.log(`  ${how.padEnd(28)} → ${parts.join('  |  ') || 'accepted, no reply and no image'}`);
  if (image && saveDir) {
    const file = join(saveDir, `${mask(sn).replace('…', '-')}-${how.replace(/\W+/g, '-')}.jpg`);
    writeFileSync(file, image);
    console.log(`  ${' '.repeat(28)}   saved ${file} — open it; a wrong decode still looks like a file`);
  }
}

/**
 * Send 1028 both documented ways, and watch for an image either way.
 *
 * Two hypotheses, and the neighbours of 1028 in the SD-card block make the second the likelier: it
 * replies with the image the way 1308 does, or it writes a still to storage and something else fetches
 * it. So the `image` event is attached BEFORE anything is sent — an inline JPEG arrives on that event
 * whichever command provoked it, and missing it would read as "no answer".
 */
async function probe(eufy: EufyMega, sn: string): Promise<Attempt[]> {
  const images: Buffer[] = [];
  const listener = (img: ImageEvent): void => void images.push(img.data);
  const sessions = [...(eufy.getP2pSessions().values() as Iterable<unknown>)] as Session[];
  for (const session of sessions) session.on('image', listener);

  const attempts: Attempt[] = [];
  const take = (): Buffer | undefined => images.shift();

  // 1. Send-and-await-a-reply. The reply payload is the answer when 1028 is a query.
  try {
    const reply = await eufy.p2pQuery(sn, 1028, { timeoutMs: REPLY_TIMEOUT_MS });
    await wait(IMAGE_GRACE_MS);
    attempts.push({ how: 'p2pQuery(1028)', reply, image: take() });
  } catch (err) {
    await wait(IMAGE_GRACE_MS);
    attempts.push({
      how: 'p2pQuery(1028)',
      error: err instanceof Error ? err.message : String(err),
      image: take(),
    });
  }

  // 2. Raw control under the 1700 wrapper, which is fire-and-forget: only the image event can answer.
  try {
    await eufy.routeControlRaw(sn, 1700, { commandType: 1028, data: { value: 0 } });
    await wait(IMAGE_GRACE_MS);
    attempts.push({ how: 'routeControlRaw(1700/1028)', image: take() });
  } catch (err) {
    attempts.push({
      how: 'routeControlRaw(1700/1028)',
      error: err instanceof Error ? err.message : String(err),
    });
  }

  for (const session of sessions) session.off?.('image', listener);
  return attempts;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
