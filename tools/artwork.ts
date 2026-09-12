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

/** One driver's device image: the render that stands for it, and which part of it to keep. */
export interface DevicePhoto {
  /** File name inside {@link DEVICE_DIR}. Carries the model code, which is what identifies a render. */
  file: string;
  /**
   * Keep only this rectangle of the render, in its own pixels, before trimming to what is left.
   *
   * For the renders that photograph the product alongside something else — a phone showing its app,
   * or the retail box. At the 75 px Homey draws a device image at, a phone is not a phone, it is a
   * grey rectangle taking half the frame from the product. Omitted — the normal case — keeps the
   * whole render, which is what an isolated one needs.
   *
   * Measured off a coordinate grid rendered over the source, so a box is tied to THAT file: replacing
   * a render means re-measuring its box. Nothing here can detect a stale one, which is why the
   * renders are committed beside the boxes that index into them.
   */
  crop?: Box;
}

/**
 * Driver id → the product render that stands for it.
 *
 * One model per driver, chosen for what it says at 75 px rather than for being the newest: a driver
 * image is a category label with a photograph's resolution, not a claim about which model you own.
 *
 * Every driver has one. Most renders are already isolated on transparency and need no crop at all —
 * which is the reason this file exists, and why `sensor` uses the entry sensor's own render rather
 * than the banner's sensors, which are a white puck on a white ground and vanish at 75 px.
 *
 * Two need a {@link DevicePhoto.crop}, and for the same reason in different degrees:
 *
 *  - **`mower`** — the line photographs every model beside a phone showing its app. The left 360 px
 *    is the mower and its dock, which is the product; the rest is the phone.
 *  - **`light`** — the eufy_life line has no isolated render at all. Every one of the eight is a
 *    retail shot: the box, the marketing art, a phone, and the product arranged around them. The
 *    string lights are the one where the product is cleanly clear of both — the bulbs hang below the
 *    box and to the right of the phone — so the bottom strip is the only crop in this table that had
 *    to dodge two things at once. It is also, at 75 px, the most obviously a LIGHT of anything in the
 *    line: four lit bulbs read as light where a floor lamp's bar reads as a sliver.
 */
export const DEVICE_PHOTOS: Readonly<Record<string, DevicePhoto>> = {
  camera: { file: 'security-T8161.webp' },
  doorbell: { file: 'security-T8210.webp' },
  station: { file: 'security-T8030.webp' },
  lock: { file: 'security-T8510.webp' },
  keypad: { file: 'security-T8960.webp' },
  sensor: { file: 'security-T8900.webp' },
  vacuum: { file: 'clean-T2266.webp' },
  mower: { file: 'mower-T2880.webp', crop: { left: 0, top: 0, width: 360, height: 500 } },
  light: { file: 'life-T8L10.webp', crop: { left: 0, top: 315, width: 485, height: 185 } },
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
