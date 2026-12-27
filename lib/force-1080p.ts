/**
 * TRIAL: asks a camera set to 1080p or 4K for 1080p just before its RTSP stream is published and again
 * once it is.
 *
 * A HomeBase camera set to 1080p was seen publishing 4K, which stayed black on an Android tablet.
 * Whether the camera heeds either write is what this is here to find out; the media line in the log
 * names the picture the stream really carries (`SPS in the stream`).
 */

import type { RtspCapability } from './rtsp-video.js';

/** The app's own values of the live-view quality. */
const FULL_HD = 2;
const ULTRA_HD = 4;

/** How long the write before the publish may hold it up. */
const WRITE_WAIT_MS = 3_000;

/** The `dev.camera()` members this needs. */
export interface StreamingQuality {
  readonly streamingQuality?: number | undefined;
  setStreamingQuality?: (value: number) => Promise<unknown>;
}

/** `rtsp`, with the 1080p writes around its publish. A write that fails or gets no answer never stops the publish. */
export function force1080p(
  rtsp: RtspCapability,
  camera: () => StreamingQuality | undefined,
  log: (...args: unknown[]) => void,
  waitMs = WRITE_WAIT_MS,
): RtspCapability {
  const force = async (when: string): Promise<void> => {
    const cam = camera();
    const was = cam?.streamingQuality;
    if (!cam?.setStreamingQuality || (was !== FULL_HD && was !== ULTRA_HD)) {
      log(`[1080p] ${when}: not sent; the camera reports streaming quality ${was ?? 'nothing'}`);
      return;
    }
    try {
      await cam.setStreamingQuality(FULL_HD);
      log(`[1080p] ${when}: the camera took it (it reported ${was}, now ${camera()?.streamingQuality ?? 'nothing'})`);
    } catch (err) {
      log(`[1080p] ${when}: failed (it reported ${was})`, err);
    }
  };
  return {
    publish: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([force('before the stream'), new Promise((r) => (timer = setTimeout(r, waitMs)))]);
      clearTimeout(timer);
      await rtsp.publish();
      void force('after the stream started');
    },
    withdraw: () => rtsp.withdraw(),
  };
}
