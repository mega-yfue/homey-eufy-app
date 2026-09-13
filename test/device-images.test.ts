import { test } from 'vitest';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { DEVICE_PHOTOS, SUBJECT_SCALE } from '../tools/artwork.js';

/** The non-white bounding box of an image, and what is left over as margin on each side. */
async function margins(path: string): Promise<{ canvas: number; left: number; top: number; right: number; bottom: number }> {
  const img = sharp(path);
  const { width = 0, height = 0 } = await img.metadata();
  assert.equal(width, height, `${path} is not square`);
  // Negated first so the white ground becomes black and `trim` finds the product rather than the page.
  const { info } = await sharp(await img.negate({ alpha: false }).png().toBuffer())
    .trim({ threshold: 10 })
    .png()
    .toBuffer({ resolveWithObject: true });
  const box = info as unknown as { width: number; height: number; trimOffsetLeft?: number; trimOffsetTop?: number };
  const left = -(box.trimOffsetLeft ?? 0);
  const top = -(box.trimOffsetTop ?? 0);
  return { canvas: width, left, top, right: width - left - box.width, bottom: height - top - box.height };
}

test('the device page image has room to be cropped without losing the product', async () => {
  // Homey does not draw the 500px image as the square it is: the device page fits it to a frame that is
  // not square, so a centre crop takes a strip off two opposite sides. At the old scale the robot vacuum
  // and the lawn mower arrived clipped — they are the widest subjects in the set, so they were cut first.
  //
  // 12.5% a side is what a centre crop to 4:3 (or 3:4) removes. Asserting the margin rather than the
  // scale is deliberate: the scale is an input, and what matters is what survives the frame.
  const safe = Math.round(500 * 0.125);
  for (const driver of Object.keys(DEVICE_PHOTOS)) {
    const m = await margins(`drivers/${driver}/assets/images/large.png`);
    for (const [side, value] of Object.entries(m)) {
      if (side === 'canvas') continue;
      assert.ok(value >= safe, `${driver} large.png has only ${value}px of ${side} margin; a 4:3 crop takes ${safe}px`);
    }
  }
}, 30_000);

test('the list thumbnail still fills its square, because nothing crops it', async () => {
  // The 75px image is drawn whole, so the headroom the device page needs would only make it small. The
  // two scales existing separately is the point; one number cannot serve both frames.
  assert.ok(SUBJECT_SCALE.small > SUBJECT_SCALE.large, 'the thumbnail should fill more than the device page image');
  for (const driver of Object.keys(DEVICE_PHOTOS)) {
    const m = await margins(`drivers/${driver}/assets/images/small.png`);
    // The CONSTRAINING axis is the one the scale acts on: a product is fitted inside the square, so only
    // its longer side reaches the scale and the other is left with whatever its proportions give it. A
    // doorbell is tall and narrow and has wide side margins for that reason, which is right, not cramped
    // — so the test asks whether the tighter axis is filled, not whether every side is.
    const tighter = Math.min(Math.max(m.left, m.right), Math.max(m.top, m.bottom));
    assert.ok(tighter <= 8, `${driver} small.png floats in its tile (${tighter}px on its longest side)`);
  }
}, 30_000);

test('no product runs off its own canvas', async () => {
  // The defect that replaced `clean-T2266`: a gallery render whose subject touched the edge is already
  // cut, and nothing downstream can put it back — it simply arrives at the tile sliced.
  for (const driver of Object.keys(DEVICE_PHOTOS)) {
    for (const size of ['small', 'large']) {
      const m = await margins(`drivers/${driver}/assets/images/${size}.png`);
      for (const [side, value] of Object.entries(m)) {
        if (side === 'canvas') continue;
        assert.ok(value > 0, `${driver} ${size}.png touches its ${side} edge`);
      }
    }
  }
}, 30_000);
