/**
 * The product photography, and where each product sits inside it.
 *
 * `assets/source/app-banner.png` is one 3840×1120 render of the eufy range on a pale studio ground.
 * Everything here is a rectangle inside THAT image: the App Store crop, and one box per driver whose
 * device image is cut from it. Two generators read this — `gen-photo-assets.ts` writes what it
 * describes and `gen-assets.ts` skips exactly those drivers — so a file cannot be claimed by both.
 *
 * Coordinates are in the source's own pixels and were read off a coordinate grid rendered over it,
 * not guessed. They are therefore tied to THIS file: replacing the photograph, or re-exporting it at
 * another scale, means re-measuring every box below. Nothing here can detect that — a stale box
 * silently crops empty ground — so the source is committed beside the boxes that index into it.
 */

/** A rectangle in `assets/source/app-banner.png`, in its own pixels. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The photograph every box below indexes into. */
export const SOURCE = 'assets/source/app-banner.png';

/**
 * The App Store crop: the device cluster, at Homey's 10:7.
 *
 * The banner is 3.43:1 and Homey's store image is 1.43:1, so the full width of the arrangement
 * cannot survive the reframe — 1900 source pixels of cluster would need 1330 of height and there are
 * 1120. Full height wins and the width is cut to 1600 around the devices' own centre, which keeps
 * every product (the sensor at the left edge, the floodlight at the right) and loses only empty
 * outer ring. Letterboxing the whole strip instead would put 250×73 of content in a 250×175 tile.
 */
export const APP_IMAGE: Box = { left: 1936, top: 0, width: 1600, height: 1120 };

/**
 * Driver id → the product in the photograph that stands for it.
 *
 * Only a driver whose device is ACTUALLY in the picture appears here. `keypad`, `vacuum`, `mower` and
 * `light` are not in the render, and inventing one — cropping the lock's keypad half as "the Keypad",
 * say — would put a picture of one product on another product's tile. Those keep the generated glyph
 * image, which says what the category is without claiming to be a photograph of it.
 *
 * `sensor` is the deliberate omission. Both sensors ARE in the render, and both are a white puck on
 * the white studio ground with a ring edge passing behind them: at the 75 px Homey draws a device
 * image at, the result is a pale smudge crossed by a dark band, which reads as a damaged image rather
 * than as a sensor. The glyph says "sensor" at that size and the photograph does not, so the glyph
 * wins. Tried at four different ground targets before giving up on it; the contrast is not there to
 * recover.
 *
 * The camera tile takes the bullet cam rather than the pan-tilt or the floodlight beside it: it is the
 * silhouette people picture when they read "camera", and it survives being drawn at 75 px.
 */
export const DEVICE_PHOTOS: Readonly<Record<string, Box>> = {
  camera: { left: 2565, top: 608, width: 220, height: 135 },
  doorbell: { left: 3324, top: 148, width: 88, height: 190 },
  // Stops at the vented base: a few more rows takes in the edge of the plinth it stands on, which at
  // 75 px is a dark bar across the bottom of the tile.
  station: { left: 2655, top: 310, width: 175, height: 240 },
  lock: { left: 2068, top: 440, width: 148, height: 212 },
};

/** Whether this driver's device image is cut from the photograph rather than drawn from its glyph. */
export function isPhotographed(driver: string): boolean {
  return driver in DEVICE_PHOTOS;
}

/**
 * How much of the square a cut-out product fills, leaving the rest as margin.
 *
 * Homey draws these at 75 px in a list, where a product that touches the edges reads as cramped and
 * one that floats reads as a product shot.
 */
export const SUBJECT_SCALE = 0.86;

/**
 * How much background to take around a product before the white point is measured.
 *
 * The measurement is the median of the crop's own border ring, so the border has to BE background —
 * a box drawn tight to the product would measure the product. Wide enough to be sure, narrow enough
 * that the ground's gradient is still flat across it.
 */
export const MARGIN = 26;

/**
 * What the studio ground is mapped to, per channel.
 *
 * Not 255. The products are lit against the same pale ground, so their own whites sit only a little
 * above it, and a gain that puts the ground at pure white pushes those over and flattens a lamp or a
 * hub's top panel into a white shape with no edges. Landing the ground just below white keeps the
 * headroom that detail lives in, and 252 against a white page is not a difference anyone can see.
 */
export const GROUND_TARGET = 252;
