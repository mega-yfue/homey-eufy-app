/**
 * Measure what the SDK costs in memory at each start-up step, in plain Node, against a real account.
 *
 *   EUFY_EMAIL=… EUFY_PASSWORD=… EUFY_COUNTRY=NL node --expose-gc tools/memory-probe.mjs [minutes]
 *
 * Optional: EUFY_SDK=/path/to/eufy-sdk/dist/index.js to measure another SDK build (default: the one this
 * app builds against). Prints rss / heapUsed/heapTotal / external / arrayBuffers, and the CPU share since the
 * previous line, after each step, then every 30 s for
 * `minutes` (default 5), then writes a heap snapshot to open in Chrome DevTools > Memory.
 *
 * The session, the heap snapshot and any captcha image go to .memory-probe/ (git-ignored). The snapshot holds
 * the session's tokens and keys: never share it, only the numbers or the DevTools summary.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { writeHeapSnapshot } from 'node:v8';

const OUT = '.memory-probe';
const minutes = Number(process.argv[2] ?? 5);
const { EUFY_EMAIL: email, EUFY_PASSWORD: password, EUFY_COUNTRY: countryCode = 'NL' } = process.env;
if (!email || !password) throw new Error('set EUFY_EMAIL and EUFY_PASSWORD');
mkdirSync(OUT, { recursive: true });

const t0 = Date.now();
const mb = (n) => (n / 1048576).toFixed(1).padStart(6);
let lastCpu = process.cpuUsage();
let lastAt = performance.now();
function mark(step) {
  const cpu = process.cpuUsage(lastCpu);
  const cpuPct = (((cpu.user + cpu.system) / 1000 / (performance.now() - lastAt)) * 100).toFixed(1).padStart(5);
  globalThis.gc?.();
  const m = process.memoryUsage();
  console.log(
    `${String(((Date.now() - t0) / 1000) | 0).padStart(4)}s ${step.padEnd(22)} rss${mb(m.rss)}  heap${mb(m.heapUsed)}/${mb(m.heapTotal)}  external${mb(m.external)}  arrayBuffers${mb(m.arrayBuffers)}  cpu${cpuPct}%`,
  );
  lastCpu = process.cpuUsage();
  lastAt = performance.now();
}

mark('node only');
const sdk = await import(process.env.EUFY_SDK ?? '@mega-yfue/eufy-sdk');
mark('sdk imported');

const eufy = new sdk.EufyMega({ email, password, countryCode, store: new sdk.FileSessionStore(`${OUT}/session.json`) });
eufy.on('error', () => {});

const ask = async (q) => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(q)).trim();
  } finally {
    rl.close();
  }
};
let result = await eufy.login();
while (result.status !== sdk.LoginStatus.Ok) {
  if (result.status === sdk.LoginStatus.TwoFactor) result = await eufy.submitVerifyCode(await ask('2FA code: '));
  else {
    writeFileSync(`${OUT}/captcha.png`, Buffer.from(String(result.image).replace(/^data:image\/\w+;base64,/, ''), 'base64'));
    result = await eufy.solveCaptcha(await ask(`captcha (see ${OUT}/captcha.png): `));
  }
}
mark('logged in');

const devices = await eufy.getDevices();
mark(`device list (${devices.length})`);
await eufy.waitForRealtime({ timeoutMs: 60_000 }).catch(() => {});
mark(`realtime (${eufy.getP2pSessions().size} p2p)`);
for (const d of devices) await eufy.getDevice(d.sn).catch(() => {});
mark('every device bound');

for (let s = 30; s <= minutes * 60; s += 30) {
  await new Promise((r) => setTimeout(r, 30_000));
  mark(`+${s}s (${eufy.getP2pSessions().size} p2p)`);
}
console.log(`heap snapshot: ${writeHeapSnapshot(`${OUT}/probe.heapsnapshot`)}`);
process.exit(0);
