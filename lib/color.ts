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

const clamp01 = (n: number): number => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));

/**
 * HSV (each 0..1) → integer RGB (each 0..255).
 *
 * `value` defaults to 1: a light's colour is sent at full value and its brightness is carried by `dim`
 * separately, so hue/saturation set the colour without also dimming it.
 */
export function hsvToRgb(hue: number, saturation: number, value = 1): Rgb {
  const h = (((hue % 1) + 1) % 1) * 6; // wrap into 0..6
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
