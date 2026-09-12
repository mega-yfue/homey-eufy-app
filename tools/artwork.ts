/**
 * The photography this app's imagery is cut from, and what each piece of it stands for.
 *
 * Two sources, because they answer different questions and are shaped differently:
 *
 *  - **`assets/source/app-banner.png`** — one 3840×1120 render of the range arranged on a pale studio
 *    ground. {@link APP_IMAGE} is a rectangle inside it, and it is the App Store image.
 *  - **`assets/source/devices/`** — per-model product renders on a TRANSPARENT ground, taken from the
 *    SDK's device gallery (`docs/public/devices/`, published at mega-yfue.github.io/devices-gallery).
 *    {@link DEVICE_PHOTOS} names one per driver, and they are the device images.
 *
 * The device renders are COPIED here rather than read from the SDK package, which ships `dist` and
 * nothing else — a generator reaching into a sibling checkout would work on the maintainer's machine
 * and nowhere else. Re-copy from the gallery to update one; the file name carries the model code, so
 * which render a tile is showing is answerable without opening it.
 *
 * `gen-photo-assets.ts` writes everything named here and `gen-assets.ts` skips exactly the drivers
 * {@link isPhotographed} claims, so no file on disk has two generators racing to write it.
 */

/** A rectangle in a source image, in that image's own pixels. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The range shot the App Store image is cut from. */
export const BANNER = 'assets/source/app-banner.png';

/** Where the per-model product renders live. */
export const DEVICE_DIR = 'assets/source/devices';

/**
 * The App Store crop: the device cluster, at Homey's 10:7.
 *
 * The banner is 3.43:1 and Homey's store image is 1.43:1, so the full width of the arrangement
 * cannot survive the reframe — 1900 source pixels of cluster would need 1330 of height and there are
 * 1120. Full height wins and the width is cut to 1600 around the devices' own centre, which keeps
 * every product (the sensor at the left edge, the floodlight at the right) and loses only empty
 * outer ring. Letterboxing the whole strip instead would put 250×73 of content in a 250×175 tile.
 *
 * Measured off a coordinate grid rendered over the source, so it is tied to THIS file: re-exporting
 * the banner at another scale means re-measuring. Nothing here can detect that — a stale box silently
 * crops empty ground — which is why the source is committed beside the box that indexes into it.
 */
export const APP_IMAGE: Box = { left: 1936, top: 0, width: 1600, height: 1120 };

/** One driver's device image: the render that stands for it, and how much of it to keep. */
export interface DevicePhoto {
  /** File name inside {@link DEVICE_DIR}. Carries the model code, which is what identifies a render. */
  file: string;
  /**
   * Keep this fraction of the render's WIDTH, from the left, before trimming to what is left.
   *
   * For the renders that photograph the product beside a phone showing its app. The phone is always
   * to the right, and at the 75 px Homey draws a device image at it is not a phone, it is a grey
   * rectangle stealing half the frame from the product. Omitted — the normal case — keeps the whole
   * render.
   */
  keepWidth?: number;
}

/**
 * Driver id → the product render that stands for it.
 *
 * One model per driver, chosen for what it says at 75 px rather than for being the newest: a driver
 * image is a category label with a photograph's resolution, not a claim about which model you own.
 *
 * Two drivers are deliberately absent and keep their generated glyph:
 *
 *  - **`light`** — every render in the eufy_life line is a RETAIL PACKAGING shot (the box, the
 *    marketing art, a phone), not an isolated product. There is nothing to cut a device image from.
 *  - **`sensor`** is present, but note what it is NOT: the banner's own sensors are a white puck on a
 *    white ground and vanish at 75 px, which is why the entry sensor's own render is used here
 *    instead. That is the general reason this file exists — the gallery renders are isolated on
 *    transparency, so they survive being drawn small in a way a crop out of a scene does not.
 */
export const DEVICE_PHOTOS: Readonly<Record<string, DevicePhoto>> = {
  camera: { file: 'security-T8161.webp' },
  doorbell: { file: 'security-T8210.webp' },
  station: { file: 'security-T8030.webp' },
  lock: { file: 'security-T8510.webp' },
  keypad: { file: 'security-T8960.webp' },
  sensor: { file: 'security-T8900.webp' },
  vacuum: { file: 'clean-T2266.webp' },
  // The only render in the mower line without a phone beside it is none of them; this one has the
  // smallest, and 72% of the width clears it with room to spare.
  mower: { file: 'mower-T2880.webp', keepWidth: 0.72 },
};

/** Whether this driver's device image is a photograph rather than its glyph drawn on white. */
export function isPhotographed(driver: string): boolean {
  return driver in DEVICE_PHOTOS;
}

/**
 * How much of the square a product fills, leaving the rest as margin.
 *
 * Homey draws these at 75 px in a list, where a product that touches the edges reads as cramped and
 * one that floats reads as a product shot.
 */
export const SUBJECT_SCALE = 0.86;
