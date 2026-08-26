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
}

const DEFAULT_CAPACITY = 4;
const DEFAULT_TARGET_DURATION = 2;

/**
 * A sliding window of fragments for one camera.
 *
 * `mediaSequence` counts fragments EVICTED, which is what `#EXT-X-MEDIA-SEQUENCE` means: the sequence
 * number of the first fragment still in the playlist. Getting it wrong makes a player either replay
 * or skip, and it is the single most common HLS bookkeeping bug.
 */
export class HlsWindow {
  private readonly capacity: number;
  private readonly fragments: Fragment[] = [];
  private nextSeq = 0;
  private evicted = 0;
  private targetDurationSeconds: number;
  /** The fMP4 initialisation segment. A playlist is not servable until this exists. */
  private initSegment?: Buffer;

  constructor({ capacity = DEFAULT_CAPACITY, targetDuration = DEFAULT_TARGET_DURATION }: HlsWindowOptions = {}) {
    this.capacity = Math.max(1, capacity);
    this.targetDurationSeconds = Math.max(1, targetDuration);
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
    while (this.fragments.length > this.capacity) {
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
   * The live media playlist.
   *
   * No `#EXT-X-ENDLIST`: the stream is live and open-ended, and adding one tells the player it has
   * reached the end and to stop polling.
   */
  playlist(basePath: string): string {
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      `#EXT-X-TARGETDURATION:${this.targetDurationSeconds}`,
      `#EXT-X-MEDIA-SEQUENCE:${this.mediaSequence}`,
      `#EXT-X-MAP:URI="${basePath}/init.mp4"`,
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
