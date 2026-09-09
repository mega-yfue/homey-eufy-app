/**
 * What a decoded still is, and how large it may be.
 *
 * A type and a bound, nothing more. There was a planar-YUV to JPEG converter here, for the in-process
 * decoders that used to hand back raw planes; `ffmpeg` encodes its own JPEG, so what is left is the
 * shape the rest of the app passes around.
 */

/** A decoded still. */
export interface Still {
  jpeg: Buffer;
  width: number;
  height: number;
}

/**
 * The longest edge a still is encoded at. A larger picture is scaled down to it.
 *
 * A bound on what crosses back and what a Homey renders, not a quality preference: a camera tile shows
 * a thumbnail, and 1080p costs bytes over P2P and pixels in a dashboard for detail nobody sees. The
 * decode itself happens at full size in a child either way, so this costs nothing to raise.
 */
export const MAX_DIMENSION = 1280;
