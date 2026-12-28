/**
 * Copy the eufy SDK's device gallery into this site, so the device list is maintained in one place.
 *
 * Runs before every `dev` and `build` (see package.json). It reads the SDK's own docs — the gallery
 * page `docs/devices-gallery.md`, its line-art icons `docs/device-icons/` and its product photos
 * `docs/public/devices/` — and writes them here as `supported-devices.md`, `device-icons/` and
 * `public/devices/`. All three are build output, ignored by git. The page is not called `devices`:
 * a static host resolves `/devices` to the photo folder of that name before the page.
 *
 * The gallery's search, photo/icon toggle and styles live inside the page itself, so they come along
 * as they are. These things are rewritten:
 *
 * - The page's opening, written for developers using the SDK, is replaced by one for people using the
 *   app — everything between the page's `<script setup>` block and its search box.
 * - Devices the app does not offer yet get a "Support in progress" badge, unless the gallery already
 *   gives them one. The Smart Sock gets a tile with the icon in `icons/` until the gallery pictures it.
 * - Links to other SDK guide pages point at the SDK's published site, since this site has no such page
 *   and fails its build on a dead link.
 *
 * The SDK checkout is found at `EUFY_SDK_DIR`, or at `../eufy-sdk` beside this repo — the same sibling
 * checkout the app itself is built against. A page whose shape this script no longer recognises fails
 * the build rather than publishing something half-copied.
 */

import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const site = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sdk = resolve(process.env.EUFY_SDK_DIR ?? join(site, "..", "..", "eufy-sdk"));
const SDK_SITE = "https://mega-yfue.github.io";

const source = {
  page: join(sdk, "docs", "devices-gallery.md"),
  icons: join(sdk, "docs", "device-icons"),
  photos: join(sdk, "docs", "public", "devices"),
};

for (const path of Object.values(source)) {
  if (!existsSync(path)) {
    throw new Error(
      `sync-devices: ${path} not found. Check out mega-yfue/eufy-sdk beside this repo, or point ` +
        "EUFY_SDK_DIR at a checkout.",
    );
  }
}

const INTRO = `# Supported devices

Anker Eufy does not carry a list of models. It asks your eufy account what each device reports and
builds the device's controls from that, so new hardware works without an app update. A device is added
when it fits one of the app's categories: cameras, doorbells, HomeBases and other stations, smart
locks, keypads, sensors, robot vacuums, robot mowers, smart lights and the Smart Display.

The gallery below is the hardware the [eufy SDK](${SDK_SITE}/) behind this app recognises by model code
(\`Txxxxx\`). It is copied from the SDK's own documentation each time this site is built.

::: info Independent and unofficial
Device names, model codes and product imagery on this page identify hardware. This app is not
affiliated with, endorsed by, or sponsored by Anker Innovations or eufy, and this page is a visual
reference — not a support or compatibility list published by either company.
:::

::: tip A reference, not a limit
Pictured means "recognised", not "the only thing that works". A device that is not shown can still be
added, and a pictured one appears in the app only when it fits one of the categories above.
:::

Devices marked **🚧 Support in progress** cannot be added to Homey yet.

`;

/** Model codes shown on the page that the app does not offer for pairing yet. */
const IN_PROGRESS = ["T8340", "T600P", "T6010"];

const BABY_MONITORS = '### 👶 Baby monitors\n\n<div class="device-gallery">\n\n';
const SMART_SOCK = '<figure>\n  <figcaption>Smart Sock <span class="model">T8340</span></figcaption>\n</figure>\n';

const BADGE_STYLE = `.device-gallery .in-progress {
  display: inline-block; margin-top: 4px; padding: 1px 8px; border-radius: 10px;
  font-size: 11px; color: var(--vp-c-warning-1); background: var(--vp-c-warning-soft);
}
`;

/** Replace the one place `from` occurs, failing the build when the gallery no longer has it. */
function replaceOnce(text, from, to) {
  if (text.split(from).length !== 2) {
    throw new Error(`sync-devices: expected exactly one ${JSON.stringify(from)} in devices-gallery.md.`);
  }
  return text.replace(from, () => to);
}

const original = readFileSync(source.page, "utf8");

const scriptEnd = original.indexOf("</script>");
const search = original.indexOf('<div class="device-search">');
if (!original.startsWith("<script setup>") || scriptEnd < 0 || search < scriptEnd) {
  throw new Error(
    "sync-devices: devices-gallery.md no longer starts with a <script setup> block followed by the " +
      "device search box. Update site/scripts/sync-devices.mjs to the page's new shape.",
  );
}

const head = original.slice(0, scriptEnd + "</script>".length);
let gallery = original
  .slice(search)
  .replace(/\]\(\/(?!devices\/)([^)\s]*)\)/g, `](${SDK_SITE}/$1)`);

if (!gallery.includes(">T8340<")) gallery = replaceOnce(gallery, BABY_MONITORS, BABY_MONITORS + SMART_SOCK);
for (const code of IN_PROGRESS) {
  const model = `<span class="model">${code}</span>`;
  if (gallery.includes(`${model}<span class="in-progress">`)) continue;
  gallery = replaceOnce(gallery, model, `${model}<span class="in-progress">🚧 Support in progress</span>`);
}
gallery = replaceOnce(gallery, "</style>", `${BADGE_STYLE}</style>`);

const page =
  `${head}\n\n<!-- Generated by site/scripts/sync-devices.mjs from the eufy SDK's docs/devices-gallery.md. Do not edit. -->\n\n` +
  INTRO +
  gallery;

writeFileSync(join(site, "supported-devices.md"), page);

for (const [from, to] of [
  [source.icons, join(site, "device-icons")],
  [source.photos, join(site, "public", "devices")],
]) {
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
}

cpSync(join(site, "icons"), join(site, "device-icons"), { recursive: true });

console.log(`sync-devices: copied the device gallery from ${sdk}`);
