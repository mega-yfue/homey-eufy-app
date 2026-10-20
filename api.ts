/**
 * A temporary probe: what Homey's app API sends back when a public route answers with something other
 * than JSON-shaped data.
 *
 * Live video on Homey Cloud needs a URL the viewer can reach, and the app API is the only public
 * address a Cloud app has. HLS is the one stream shape that is a series of ordinary requests, so it
 * could pass through such a route if Homey hands a handler's return value through unchanged. These two
 * routes answer with a playlist string and a `Buffer` of four MPEG-TS null packets; how they arrive
 * (raw, or JSON-encoded as a quoted string and `{"type":"Buffer",…}`) is the whole question. Each
 * request is logged, so a player that fetches one shows up in the app log too.
 */

interface ApiArgs {
  homey: { app: { log: (...args: unknown[]) => void } };
}

/** Four MPEG-TS null packets (PID 0x1FFF): a syntactically valid segment carrying no media. */
const NULL_SEGMENT = Buffer.concat(
  Array.from({ length: 4 }, () => {
    const packet = Buffer.alloc(188, 0xff);
    packet.set([0x47, 0x1f, 0xff, 0x10]);
    return packet;
  }),
);

const PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-TARGETDURATION:2',
  '#EXT-X-MEDIA-SEQUENCE:0',
  '#EXTINF:2.0,',
  'segment.ts',
  '#EXT-X-ENDLIST',
  '',
].join('\n');

/** Homey loads the app API from this module's default export, one method per route in `app.json`. */
export default {
  async getHlsProbePlaylist({ homey }: ApiArgs): Promise<string> {
    homey.app.log('[hls-probe] playlist requested');
    return PLAYLIST;
  },

  async getHlsProbeSegment({ homey }: ApiArgs): Promise<Buffer> {
    homey.app.log('[hls-probe] segment requested');
    return NULL_SEGMENT;
  },
};
