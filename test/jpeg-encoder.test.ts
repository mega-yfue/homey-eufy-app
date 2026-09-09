import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { encode as encodeUpstream } from 'jpeg-js';
import { encodeJpeg, type RawImage } from '../lib/vendor/jpeg-encoder.js';
import { planesOfI420, toStill } from '../lib/still.js';

/**
 * The vendored encoder must produce the SAME BYTES as the one it was copied from.
 *
 * That is the whole contract. `lib/vendor/jpeg-encoder.ts` exists to make one table cheap, not to
 * encode differently, and a JPEG that is merely *plausible* is exactly the failure that ships: nobody
 * reviews a snapshot pixel by pixel, and a subtly wrong Huffman table shows up as a smear in one
 * corner of one camera months later. So this compares hashes rather than dimensions, and it keeps
 * `jpeg-js` in the tree as a devDependency purely to have something to compare against.
 *
 * If this ever fails after a `jpeg-js` bump, the vendored file is not automatically wrong — read the
 * upstream diff first. `jpeg-js` has published nothing since 0.4.4 in October 2022.
 */
const sha = (data: Uint8Array): string => createHash('sha256').update(Buffer.from(data)).digest('hex');

/** Four kinds of content, because what differs between encoders is which code paths get exercised. */
function picture(width: number, height: number, kind: 'gradient' | 'noise' | 'flat' | 'extreme'): RawImage {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    const px = i / 4;
    if (kind === 'gradient') {
      data[i] = px % 256;
      data[i + 1] = (px >> 4) % 256;
      data[i + 2] = (px >> 8) % 256;
    } else if (kind === 'noise') {
      // Deterministic, and dense enough to reach the widest DC/AC categories — which is where a
      // mis-transcribed bitcode table would show and a gradient would not.
      data[i] = Math.imul(px, 2654435761) >>> 24;
      data[i + 1] = (Math.imul(px + 1, 40503) >>> 16) & 255;
      data[i + 2] = Math.imul(px + 7, 2246822519) >>> 24;
    } else if (kind === 'flat') {
      data[i] = data[i + 1] = data[i + 2] = 128;
    } else {
      const on = px % 2 === 0;
      data[i] = on ? 255 : 0;
      data[i + 1] = on ? 0 : 255;
      data[i + 2] = on ? 255 : 0;
    }
    data[i + 3] = 255;
  }
  return { data, width, height };
}

const SIZES = [
  [8, 8], // one macroblock
  [17, 9], // not a multiple of 8 either way — the edge padding path
  [640, 360],
  [960, 540], // what a 1080p capture is stepped down to
] as const;
const KINDS = ['gradient', 'noise', 'flat', 'extreme'] as const;

for (const quality of [1, 50, 85, 100]) {
  test(`the vendored encoder is byte-identical to jpeg-js at quality ${quality}`, () => {
    for (const [width, height] of SIZES) {
      for (const kind of KINDS) {
        const image = picture(width, height, kind);
        assert.equal(
          sha(encodeJpeg(image, quality).data),
          sha(encodeUpstream(image, quality).data),
          `${kind} ${width}x${height} at q=${quality}`,
        );
      }
    }
  });
}

test('toStill produces the same bytes through the vendored encoder as through jpeg-js', () => {
  // The matrix above feeds the encoder directly. This goes through the pipeline that actually runs —
  // I420 in, crop and downscale applied — and compares `toStill`'s JPEG against upstream's encode of
  // the identical RGBA, which the test reconstructs the only way it can: by asking `toStill` for a
  // picture it does not downscale, and re-deriving the conversion here would test the copy instead.
  const width = 96;
  const height = 64;
  const buffer = Buffer.alloc(width * height * 1.5);
  for (let i = 0; i < buffer.length; i++) buffer[i] = (Math.imul(i, 2654435761) >>> 24) & 255;
  const planes = planesOfI420(buffer, { width, height }, { left: 8, top: 4, width: 80, height: 56 });

  const still = toStill(planes);
  assert.equal(still.width, 80, 'below MAX_DIMENSION, so the crop passes through unscaled');
  assert.equal(still.height, 56);

  // Same input, same encoder settings, upstream's implementation: `toStill`'s RGBA is deterministic,
  // so anything the vendored encoder got wrong shows up as different bytes here.
  const rgba = rgbaOfPlanes(planes);
  assert.equal(sha(still.jpeg), sha(encodeUpstream({ data: rgba, width: 80, height: 56 }, 85).data));
});

/**
 * `toStill`'s YUV→RGBA conversion, restated.
 *
 * A copy of production code in a test is normally the wrong move. Here it is the point: this test asks
 * whether the ENCODER changed the bytes, so the conversion feeding both sides has to be the same one,
 * and `toStill` does not hand its intermediate out. If this drifts from `lib/still.ts` the test starts
 * failing for the wrong reason — which is loud, and the correct failure mode for a copy.
 */
function rgbaOfPlanes(p: ReturnType<typeof planesOfI420>): Buffer {
  const clamp = (n: number): number => (n < 0 ? 0 : n > 255 ? 255 : n);
  const rgba = Buffer.allocUnsafe(p.width * p.height * 4);
  for (let row = 0; row < p.height; row++) {
    const srcRow = p.top + row;
    const lumaRow = srcRow * p.strideY;
    const chromaRow = (srcRow >> 1) * p.strideC;
    for (let col = 0; col < p.width; col++) {
      const srcCol = p.left + col;
      const y = p.y[lumaRow + srcCol]! - 16;
      const chroma = chromaRow + (srcCol >> 1);
      const u = p.u[chroma]! - 128;
      const v = p.v[chroma]! - 128;
      const at = (row * p.width + col) * 4;
      rgba[at] = clamp((298 * y + 409 * v + 128) >> 8);
      rgba[at + 1] = clamp((298 * y - 100 * u - 208 * v + 128) >> 8);
      rgba[at + 2] = clamp((298 * y + 516 * u + 128) >> 8);
      rgba[at + 3] = 255;
    }
  }
  return rgba;
}
