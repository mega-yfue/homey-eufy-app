/**
 * Homey's colour model → eufy's.
 *
 * Homey gives a light its colour as `light_hue` and `light_saturation`, each 0..1; the eufy SDK's
 * `setColor` wants integer R/G/B channels 0..255. Brightness is separate on both sides (Homey `dim`,
 * eufy `lightBrightness`), and the SDK's `setColor` "preserves configured brightness" — so the colour
 * is converted at FULL value and the bulb keeps whatever dim level it is on.
 */

/** Integer RGB channels, matching the SDK's `RgbColor`. */
export interface Rgb {
  red: number;
  green: number;
  blue: number;
}

const finite = (n: number): number => (Number.isFinite(n) ? n : 0);
const clamp01 = (n: number): number => Math.min(1, Math.max(0, finite(n)));

/**
 * HSV (each 0..1) → integer RGB (each 0..255).
 *
 * `value` defaults to 1: a light's colour is sent at full value and its brightness is carried by `dim`
 * separately, so hue/saturation set the colour without also dimming it.
 */
export function hsvToRgb(hue: number, saturation: number, value = 1): Rgb {
  const h = (((finite(hue) % 1) + 1) % 1) * 6; // wrap into 0..6
  const s = clamp01(saturation);
  const v = clamp01(value);

  const i = Math.floor(h);
  const f = h - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);

  const rows: readonly (readonly [number, number, number])[] = [
    [v, t, p],
    [q, v, p],
    [p, v, t],
    [p, q, v],
    [t, p, v],
    [v, p, q],
  ];
  const [r, g, b] = rows[i % 6]!;

  return { red: Math.round(r * 255), green: Math.round(g * 255), blue: Math.round(b * 255) };
}

/** A colour as its two Homey axes, either of which may be missing or not a number. */
export interface ColorAxes {
  hue?: unknown;
  saturation?: unknown;
}

/** The first axis value that is actually a number, else the fallback. */
function axis(sent: unknown, held: unknown, fallback: number): number {
  for (const candidate of [sent, held]) {
    if (candidate === null || candidate === undefined || candidate === '') continue;
    const n = Number(candidate);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

/**
 * The colour one `setColor` should carry: the axes Homey SENT, completed by the ones it HELD.
 *
 * A colour write names only the axes that changed, so the other one has to come from the capability.
 * That read is only trustworthy for an axis the user did not touch — Homey commits a capability after
 * its listener resolves, so an axis being set in the same act still reads as its previous value
 * there. Which is why the listener gathers both axes first (see `COLOR_DEBOUNCE_MS` in
 * lib/device-base.ts) and this is the completion for what is genuinely unchanged.
 *
 * Both axes fall back to a constant only when nothing has ever set them: full saturation, because a
 * colour-capable light that has never reported one is not showing white, and hue 0 because there is
 * no neutral hue to pick — an arbitrary colour beats refusing the write the user just asked for.
 */
export function colorWrite(sent: ColorAxes, held: ColorAxes): Rgb {
  return hsvToRgb(axis(sent.hue, held.hue, 0), axis(sent.saturation, held.saturation, 1));
}
