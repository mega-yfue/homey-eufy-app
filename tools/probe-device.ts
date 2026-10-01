/**
 * Show, for every device on an account, exactly what this app would make of it — the way the app
 * would, using its OWN mapping code.
 *
 * It runs `device.describe()` through `capabilitiesFor` (the single source of truth the app installs
 * from) and reports, per device: the capabilities it gets, which are hidden from the tile, which reads
 * the device offered that we deliberately WITHHELD, which reads we could not render at all (the
 * actionable gap), which reads the SDK says not to trust, and the detections it can fire. It resolves
 * nothing itself — a line here is a line the app would produce.
 *
 *   EUFY_EMAIL=… EUFY_PASSWORD=… EUFY_COUNTRY=NL npx tsx tools/probe-device.ts [serial]
 *
 * Serials and names are masked, so the output is safe to paste into an issue. Give a serial to limit
 * it to one device. `EUFY_OPENUDID` overrides the device identity (see lib/identity.ts).
 */

import { createInterface } from 'node:readline/promises';
import { EufyMega, unreflectedMembers, type DeviceManifest } from '@mega-yfue/eufy-sdk';
import {
  STANDARD,
  capabilitiesFor,
  isTileHidden,
  isWithheld,
  type Binding,
} from '../lib/capability-map.js';
import { tileFor } from '../lib/routing.js';

/** A device identity of this probe's own, so a run never displaces the phone app or Homey. */
const OPENUDID = process.env.EUFY_OPENUDID ?? 'homey-eufy-device-probe';

/** `T8410P0012345678` → `T8410…5678`, so the output can be pasted anywhere. */
function mask(sn: string): string {
  return sn.length > 9 ? `${sn.slice(0, 5)}…${sn.slice(-4)}` : '(serial)';
}

/** A one-word flag string for a binding, so a reader can see how a capability is driven. */
function flags(b: Binding | undefined): string {
  if (!b) return 'event'; // a capability with no binding — a detection alarm, fed by events
  const f: string[] = [`${b.capability}.${b.property}`];
  if (b.color) f.push('colour');
  else if (b.command) f.push('command');
  else if (b.setter) f.push('write-only');
  else if (b.writable) f.push('writable');
  // A capability this app drives with VERBS, on a unit that installed none of them, is read-only and
  // looks identical to one that was never meant to be written — which is what a robot whose Clean
  // button does nothing looks like from here. Say which it is: this line is the answer to that.
  else if (STANDARD[`${b.capability}.${b.property}`]?.command) f.push('read (no verbs installed)');
  else f.push('read');
  if (b.derive) f.push(`→${b.derive.id}`);
  return f.join(' ');
}

/** Everything the app would make of one device's manifest — computed from the app's own code. */
function report(manifest: DeviceManifest, bound: Record<string, () => unknown>): string[] {
  const { capabilities, bindings, skipped } = capabilitiesFor(manifest);
  const lines: string[] = [];

  const hidden = [...bindings.values()].filter((b) => isTileHidden(b.capability, b.property)).map((b) => b.id);
  const withheld: string[] = [];
  const unreflected: string[] = [];
  const events = new Set<string>();

  for (const detail of manifest.details ?? []) {
    for (const read of detail.reads ?? []) {
      if (isWithheld(detail.capability, read.property)) withheld.push(`${detail.capability}.${read.property}`);
    }
    for (const event of detail.events ?? []) events.add(event);
    // Reads the SDK says disagree with their own setter — from the LIVE bound object. A capability
    // whose whole surface is inbound events names no accessor and reaches no object to walk.
    const get = detail.accessor ? bound[detail.accessor] : undefined;
    const surface = typeof get === 'function' ? get() : undefined;
    if (surface && typeof surface === 'object') {
      for (const m of unreflectedMembers(surface)) unreflected.push(`${detail.capability}.${m}`);
    }
  }

  const shown = capabilities.filter((id) => !hidden.includes(id));
  lines.push(`  capabilities (${capabilities.length}):`);
  for (const id of shown) lines.push(`    ${id.padEnd(34)} ${flags(bindings.get(id))}`);
  if (hidden.length) {
    lines.push(`  hidden from the tile (${hidden.length}) — Flow only:`);
    for (const id of hidden) lines.push(`    ${id.padEnd(34)} ${flags(bindings.get(id))}`);
  }
  if (withheld.length) lines.push(`  withheld on purpose: ${[...new Set(withheld)].sort().join(', ')}`);
  if (unreflected.length) lines.push(`  read not trusted (unreflected): ${[...new Set(unreflected)].sort().join(', ')}`);
  if (events.size) lines.push(`  detections/events: ${[...events].sort().join(', ')}`);
  if (skipped.length) {
    lines.push(`  ⚠ NOT RENDERED (offered, no mapping) — ${skipped.length}:`);
    for (const s of skipped) lines.push(`    ${s}`);
  }
  return lines;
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
        console.log('\neufy asked for a captcha. Save this data URL to a file and open it:\n');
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

    const wanted = process.argv.slice(2).find((a) => !a.startsWith('--'));
    const records = await eufy.getDevices();
    let shown = 0;
    for (const record of records) {
      const sn = record.sn ?? (record as { device_sn?: string }).device_sn;
      if (!sn || (wanted && sn !== wanted)) continue;
      const dev = await eufy.getDevice(sn).catch(() => undefined);
      if (!dev) continue;
      const manifest = dev.describe();
      const tile = tileFor(manifest, dev) ?? '(no tile — not accepted by any driver)';
      const model = manifest.model ?? manifest.modelName;
      console.log(`=== ${String(model).padEnd(10)} ${mask(sn)}  → ${tile} ===`);
      const bound = dev as unknown as Record<string, () => unknown>;
      for (const line of report(manifest, bound)) console.log(line);
      console.log('');
      shown += 1;
    }
    if (!shown) throw new Error(wanted ? `${mask(wanted)} is not on this account` : 'no devices');
  } finally {
    rl.close();
    await eufy.disconnect().catch(() => undefined);
    await eufy.logout().catch(() => undefined);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
