/**
 * The HLS state for one camera: an init segment plus a sliding window of media fragments.
 *
 * The SDK's `recordFragments()` yields exactly what HLS wants — an fMP4 init segment followed by
 * keyframe-bounded CMAF fragments — so nothing here transcodes. This is bookkeeping: keep the last
 * few fragments, number them, and render the playlist that points at them.
 *
 * Pure on purpose. Everything that decides what a player sees is decided here, where it can be tested
 * without a camera, a network or a Homey; `media-server.ts` only moves the bytes.
 */

/** One media fragment, as handed over by the SDK. */
export interface Fragment {
  /** Monotonic sequence number, assigned on append. */
  seq: number;
  /** Fragment payload. */
  data: Buffer;
  /** Duration in seconds, as the muxer reports it. */
  duration: number;
}

export interface HlsWindowOptions {
  /**
   * How many fragments to keep. Three is the HLS minimum for a stable live playlist; more buys a
   * late joiner more history at the cost of memory, and memory is the scarce thing on a Homey.
   */
  capacity?: number;
  /**
   * `#EXT-X-TARGETDURATION`, in seconds. Must be >= the longest fragment or players stall, so it is
   * raised automatically when a longer fragment arrives rather than trusted from configuration.
   */
  targetDuration?: number;
  /**
   * The most bytes to hold, across all retained fragments.
   *
   * The limit that actually bounds memory. `capacity` counts fragments, and a fragment is two seconds
   * of whatever bitrate the camera picked — so a count is a proxy that fails exactly where it matters,
   * on the high-bitrate camera that fills a Homey's memory fastest.
   */
  maxBytes?: number;
}

const DEFAULT_CAPACITY = 4;
const DEFAULT_TARGET_DURATION = 2;

/**
 * Bytes retained per camera. 6 MB is roughly three seconds of a 2K stream, and with the default
 * two-camera cap it keeps the retained video under about 12 MB — a share of a Homey's budget that
 * leaves room for the rest of the app. A camera that exceeds it simply keeps fewer fragments, which
 * costs a late joiner some history and costs a live viewer nothing.
 */
const DEFAULT_MAX_BYTES = 6 * 1024 * 1024;

/**
 * A sliding window of fragments for one camera.
 *
 * `mediaSequence` counts fragments EVICTED, which is what `#EXT-X-MEDIA-SEQUENCE` means: the sequence
 * number of the first fragment still in the playlist. Getting it wrong makes a player either replay
 * or skip, and it is the single most common HLS bookkeeping bug.
 */
export class HlsWindow {
  private readonly capacity: number;
  private readonly maxBytes: number;
  private readonly fragments: Fragment[] = [];
  private nextSeq = 0;
  private evicted = 0;
  private targetDurationSeconds: number;
  /** The fMP4 initialisation segment. A playlist is not servable until this exists. */
  private initSegment?: Buffer;

  constructor({
    capacity = DEFAULT_CAPACITY,
    targetDuration = DEFAULT_TARGET_DURATION,
    maxBytes = DEFAULT_MAX_BYTES,
  }: HlsWindowOptions = {}) {
    this.capacity = Math.max(1, capacity);
    this.maxBytes = Math.max(1, maxBytes);
    this.targetDurationSeconds = Math.max(1, targetDuration);
  }

  /** Bytes currently held. Every fragment is a Buffer, so this is off-heap memory. */
  get bytes(): number {
    return this.fragments.reduce((total, f) => total + f.data.length, 0);
  }

  /** Store the init segment. Replacing it resets the window: old fragments no longer decode. */
  setInit(data: Buffer): void {
    const changed = !this.initSegment || !this.initSegment.equals(data);
    this.initSegment = data;
    if (changed && this.fragments.length) {
      this.evicted += this.fragments.length;
      this.fragments.length = 0;
    }
  }

  get init(): Buffer | undefined {
    return this.initSegment;
  }

  /** Whether a player can be served yet — an init segment and at least one fragment. */
  get ready(): boolean {
    return Boolean(this.initSegment) && this.fragments.length > 0;
  }

  get targetDuration(): number {
    return this.targetDurationSeconds;
  }

  /** Sequence number of the oldest fragment still served. */
  get mediaSequence(): number {
    return this.evicted;
  }

  get size(): number {
    return this.fragments.length;
  }

  /** Append a fragment, evicting the oldest once the window is full. Returns its sequence number. */
  append(data: Buffer, duration: number): number {
    const seq = this.nextSeq++;
    const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : this.targetDurationSeconds;
    this.fragments.push({ seq, data, duration: safeDuration });
    // A player stalls if any fragment exceeds the advertised target, so grow to fit rather than clamp.
    this.targetDurationSeconds = Math.max(this.targetDurationSeconds, Math.ceil(safeDuration));
    // Two limits, because one of them does not bound memory. `capacity` is about HLS — three
    // fragments is the minimum for a stable live playlist — and says nothing about bytes: a fragment
    // is two seconds of whatever bitrate the camera chose, and on a 2K camera three of them is a
    // different number entirely from three on a 1080p one. The byte budget is what actually holds
    // this process inside a memory limit. One fragment is always kept: a window with none in it
    // cannot be played at all, which is worse than being briefly over budget.
    while (this.fragments.length > this.capacity || (this.fragments.length > 1 && this.bytes > this.maxBytes)) {
      this.fragments.shift();
      this.evicted += 1;
    }
    return seq;
  }

  /** One fragment by sequence number, or `undefined` once it has aged out. */
  get(seq: number): Fragment | undefined {
    return this.fragments.find((f) => f.seq === seq);
  }

  /**
   * One SERVABLE segment by sequence number: the init segment prepended to the fragment.
   *
   * Self-initialising, so a segment decodes on its own wherever the player starts reading — which is
   * what makes the separate `init.mp4` fetch optional instead of load-bearing. Homey's player was
   * observed skipping that fetch entirely: playlist, then media, never the init — and a `moof` with
   * no `moov` in front of it has no codec config, so it decoded to nothing.
   *
   * Concatenated at SERVE time and not retained: the init is one or two KB against a quarter-MB
   * fragment, and holding pre-joined copies would double the window's memory for bytes a Buffer
   * concat produces in microseconds. A demuxer reading a sequence of these sees `ftyp`+`moov` again
   * at each segment boundary and skips the duplicates — that is normal fMP4 handling.
   */
  segment(seq: number): Buffer | undefined {
    const fragment = this.get(seq);
    if (!fragment) return undefined;
    return this.initSegment ? Buffer.concat([this.initSegment, fragment.data]) : fragment.data;
  }

  /**
   * The live media playlist.
   *
   * No `#EXT-X-ENDLIST`: the stream is live and open-ended, and adding one tells the player it has
   * reached the end and to stop polling.
   */
  playlist(basePath: string): string {
    // No `#EXT-X-MAP`. The segments this window serves are SELF-INITIALISING — see {@link get} — so
    // the playlist must not point at a separate init: a compliant player would prepend it and hand
    // its demuxer two copies of `ftyp`+`moov` per segment. This is not a stylistic choice: Homey's
    // player was observed fetching the playlist and a media segment and never `init.mp4`, and an fMP4
    // fragment without its `moov` carries no codec config — undecodable, a black tile, no error.
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      `#EXT-X-TARGETDURATION:${this.targetDurationSeconds}`,
      `#EXT-X-MEDIA-SEQUENCE:${this.mediaSequence}`,
    ];
    for (const f of this.fragments) {
      lines.push(`#EXTINF:${f.duration.toFixed(3)},`);
      lines.push(`${basePath}/${f.seq}.m4s`);
    }
    return `${lines.join('\n')}\n`;
  }

  /** Drop everything. Used when the underlying camera session ends. */
  reset(): void {
    this.evicted += this.fragments.length;
    this.fragments.length = 0;
    this.initSegment = undefined;
  }
}
