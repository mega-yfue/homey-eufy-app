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
 * `gen-photo-assets.ts` writes everything named here. `test/device-images.test.ts` then measures what
 * it wrote — margins, fill, and whether a subject runs off its canvas — so this module is also what a
 * hand-placed replacement photograph is held to.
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
 * Every driver has one, and the choice is made on TWO checks a render has to pass before its subject
 * is worth anything at this size:
 *
 *  1. **It must not be clipped by its own canvas.** A gallery render whose product runs off the edge
 *     is already cut, and nothing downstream can put it back — it just arrives at the tile sliced.
 *     `clean-T2266` was exactly that (its alpha reached three edges) and was replaced.
 *  2. **Whatever else is in frame must be separable by a rectangle, or belong there.** Several lines
 *     photograph the product beside a phone showing its app.
 *
 * `light` passes the second check with a {@link DevicePhoto.crop}: the eufy_life line has no isolated
 * render at all — every one of the eight is a retail shot with the box, the marketing art and a phone
 * — but the string lights' bulbs hang below the box and to the right of the phone, so the bottom
 * strip is product and nothing else. It is also the most obviously a LIGHT of anything in the line at
 * 75 px: four lit bulbs read as light where the floor lamp's bar reads as a sliver.
 *
 * `mower` FAILS it, and is the reason the second check is worded as it is. All three renders in the
 * line put the phone against the machine's rear, overlapping it in both axes; every rectangle that
 * clears the phone takes the rear wheel or a bite of the skirt with it, which is a product that looks
 * broken rather than one photographed with a phone. So it is kept whole. A companion object in frame
 * is a marketing convention; a severed wheel is a defect.
 */
export const DEVICE_PHOTOS: Readonly<Record<string, DevicePhoto>> = {
  camera: { file: 'security-T8161.webp' },
  doorbell: { file: 'security-T8210.webp' },
  station: { file: 'security-T8030.webp' },
  lock: { file: 'security-T8510.webp' },
  keypad: { file: 'security-T8960.webp' },
  sensor: { file: 'security-T8900.webp' },
  display: { file: 'security-T87A0.webp' },
  vacuum: { file: 'clean-T2272.webp' },
  mower: { file: 'mower-T280B.webp' },
  light: { file: 'life-T8L10.webp', crop: { left: 0, top: 315, width: 485, height: 185 } },
};

/**
 * The model code a render is named for — `security-T8161.webp` answers `T8161`.
 *
 * The file name is `<line>-<model>.<ext>`, as the gallery publishes it, so the code is what sits
 * between the line prefix and the extension.
 */
export function photoModel(photo: DevicePhoto): string {
  return photo.file.replace(/^[a-z]+-/, '').replace(/\.[a-z]+$/, '').toUpperCase();
}

/**
 * How much of the square a product fills, leaving the rest as margin — per output size.
 *
 * Two numbers rather than one, because the two sizes are drawn differently and only one of them is
 * shown as the square it is.
 *
 * **`small` (75 px) is a list thumbnail** and Homey draws it whole. A product that touches the edges
 * reads as cramped and one that floats reads as a product shot, which is what 0.86 buys.
 *
 * **`large` (500 px) is the device page**, and Homey does not show all of it: the image is fitted to a
 * frame that is not square, so a centre crop takes a strip off two opposite sides. At 0.86 the subject
 * ran into that crop and arrived clipped — reported on the robot vacuum and the lawn mower, which is
 * the shape of the evidence: those two are the WIDEST subjects in the set (their content fills 408 px
 * and 430 px of the 500 px square, against 310 px for a camera), so they are the first to be cut and a
 * narrow subject is not cut at all.
 *
 * 0.70 leaves 15% of the square as margin on each side, so a centre crop as aggressive as 4:3 in either
 * direction still lands on empty ground. Extra margin is the ONLY lever an app has here — the frame and
 * its aspect belong to Homey, and nothing in the SDK reports them — so it is set by what survives rather
 * than by a measured crop.
 */
export const SUBJECT_SCALE: Readonly<Record<'small' | 'large', number>> = {
  small: 0.86,
  large: 0.7,
};
