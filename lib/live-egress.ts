/**
 * Serve a camera's live P2P stream over loopback HTTP, so Homey's player can pull it.
 *
 * Homey plays live video from a URL. Where the station serves RTSP itself the app is out of the media
 * path entirely (`lib/rtsp-video.ts`), and that is the good case. A HomeBase 3 refuses TCP 554
 * outright, so those cameras have no live tile at all — and `camera().live()` is the only other source
 * of frames there.
 *
 * This is the smallest thing that turns those frames into a URL: an HTTP server bound to loopback,
 * one path per camera, handing out either the raw Annex-B the camera already sends or the same frames
 * wrapped in fragmented MP4 (`lib/fmp4.ts`). No transcode, no subprocess, no media server.
 *
 * **Three rules keep video out of this app's memory**, which is what a media server in-process gets
 * wrong and why one was rejected before:
 *
 *   - **Lazy.** The P2P pull starts on the first viewer and is released the moment the last one goes.
 *     An unwatched camera costs nothing, is not woken, and does not hold its station's single serving
 *     slot against a sibling — the SDK arbitrates that by consumer count, so lingering here would
 *     look like watching.
 *   - **Shared.** One pull feeds every viewer. Each gets its own fMP4 timeline — a late joiner starts
 *     at zero rather than being told to seek — but the sample bytes are the same buffer.
 *   - **Lossy.** A viewer that cannot keep up has frames dropped until the next keyframe rather than
 *     buffered. A slow socket must not become this app's memory problem, which is the whole reason the
 *     old design was killed.
 *
 * **An app may listen** — measured on a Homey Pro, which binds and logs its port. What is still
 * unknown, in the order it would fail: whether Homey's frontend pulls a loopback URL registered with
 * `createVideoOther` at all, and whether it demuxes raw Annex-B when told the codec. Each has a log
 * line, and how a player LEAVES separates them: never connected, connected to a path nothing was
 * published at, or connected, took bytes and gave up.
 */

import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  Fmp4Session,
  buildInit,
  collectParameterSets,
  describeAccessUnit,
  detectCodec,
  isKeyframe,
  parseAnnexB,
  toLengthPrefixed,
  type Codec,
  type ParameterSets,
} from "./fmp4.js";
import { memory } from "./memory.js";
import type { LiveFrame, LiveSource } from "./snapshot.js";

/**
 * Whether a start failed because a sibling camera holds the station.
 *
 * Matched on the SDK's own wording rather than a type, since it throws a plain Error. A miss costs
 * only the retry that would have cleared it — the failure is still reported either way.
 */
function isStationBusy(err: unknown): boolean {
  return err instanceof Error && err.message.includes("already serving");
}

/** How the frames reach the player. */
export type EgressFormat = "fmp4" | "raw";

/** How often a running stream reports what it has actually done, while anyone is watching. */
const STATS_MS = 30_000;

/** How much a single viewer may have queued before its frames are dropped to the next keyframe. */
const MAX_BACKLOG = 4 * 1024 * 1024;

/**
 * How far a dropping viewer's queue must drain before a keyframe is written to it again.
 *
 * Without this, a player that stops reading altogether is handed every keyframe and the deltas behind
 * it until the queue trips {@link MAX_BACKLOG} again, so the backlog grows by one group of pictures
 * per keyframe and is never bounded at all.
 */
const RESUME_BACKLOG = 1024 * 1024;

/**
 * How many keyframes the geometry must hold before it is pinned into the init segment.
 *
 * These cameras ramp resolution at startup — 1080p then 2K on some models — and an init segment
 * states the geometry once. Waiting costs a keyframe of latency; not waiting costs a permanent
 * re-encode, which is the thing this exists to avoid.
 */
const SETTLE_KEYFRAMES = 2;

/** Milliseconds per frame, used for the fragment duration when the stream states no cadence. */
const FRAME_MS = 40;

/** One attached viewer. */
interface Viewer {
  write(chunk: Buffer): boolean;
  queued(): number;
  end(): void;
  session: Fmp4Session;
  primed: boolean;
  dropping: boolean;
  /** What this viewer was actually sent, so a player that connects and gives up is distinguishable. */
  since: number;
  frames: number;
  bytes: number;
}

/** One camera's pull, and everyone watching it. */
class Feed {
  private source?: LiveSource;
  private starting?: Promise<void>;
  private readonly viewers = new Set<Viewer>();

  private stats?: NodeJS.Timeout;

  private codec?: Codec;
  private sets: ParameterSets = {};
  private geometry?: { width: number; height: number };
  private held = 0;
  private init?: Buffer;
  /** The codec last passed to `onCodec`, so it is reported once per pull and again only on a change. */
  private reported?: string;

  constructor(
    private readonly open: () => Promise<LiveSource>,
    private readonly format: EgressFormat,
    private readonly log: (message: string) => void,
    private readonly onCodec?: (codec: string) => void,
  ) {}

  async attach(viewer: Viewer): Promise<void> {
    this.viewers.add(viewer);
    // One start attempt, shared by everyone who arrives during it: a browser that retries must not
    // open a P2P session per retry. A FAILED one is forgotten as it fails, or the cached rejection is
    // what every later viewer gets — a camera refused once could never be opened again, and the retry
    // did not even reach the SDK (no "opening the camera pull" line, just the same error, forever).
    this.starting ??= this.start().catch((err: unknown) => {
      this.starting = undefined;
      throw err;
    });
    try {
      await this.starting;
    } catch (err) {
      this.viewers.delete(viewer);
      throw err;
    }
    if (this.format === "fmp4" && this.init) {
      viewer.write(this.init);
      viewer.primed = true;
    }
  }

  /** Whether this viewer is still attached — `res` fires both `close` and `error` on a bad exit. */
  has(viewer: Viewer): boolean {
    return this.viewers.has(viewer);
  }

  /** Whether this feed is holding a pull — so the station's one slot may be its. */
  get running(): boolean {
    return Boolean(this.source ?? this.starting);
  }

  /**
   * Release the pull the moment the last viewer goes, rather than lingering on it.
   *
   * A station serves ONE camera at a time, and the SDK arbitrates that by consumer count: a sibling
   * pull with no consumers is dropped so the camera somebody just asked for can start, while one that
   * is genuinely being watched is left alone. It also keeps a stopped source around for ~8 s of its
   * own, so reopening the SAME camera stays cheap.
   *
   * This used to hold the consumer for 10 s after the last viewer left, to make exactly that reopen
   * cheap — duplicating the grace the SDK already provides, and defeating its arbitration in the
   * process: an unwatched camera still counted as watched, so the next camera opened was refused with
   * "the station is already serving channel N to a viewer". Measured 3.6 s after a player left.
   */
  detach(viewer: Viewer): void {
    this.viewers.delete(viewer);
    if (this.viewers.size) return;
    this.stop("the last viewer left");
  }

  /**
   * Open the camera pull, and keep it only if somebody is still watching when it lands.
   *
   * Opening takes seconds, and every viewer can leave inside them. `stop()` has no source to stop at
   * that point, so the pull that then arrives is stopped here — otherwise it runs with nobody
   * watching and nothing left to end it.
   */
  private async start(): Promise<void> {
    this.log("[live] a viewer arrived; opening the camera pull");
    const source = await this.open();
    if (!this.viewers.size) {
      this.starting = undefined;
      source.stop();
      return;
    }
    this.log("[live] pull open; waiting for a keyframe");
    this.source = source;
    source.on("video", (frame) => this.onFrame(frame));
    source.on("error", (err) => this.stop(`stream error: ${err.message}`));
    source.on("stop", () => this.stop("the camera stopped"));
    // A battery camera's pull is budgeted — ~45 s, then a short grace, then the SDK stops it to protect
    // the cell. The question it is asking is "is anyone still watching", and this is the only place
    // that knows: extend while a viewer is attached, and stay silent when none is, which is the same
    // answer detaching gives. Unanswered, a watched stream dies every ~55 s and the player
    // reconnects into a fresh pull — which is what a Homey Pro showed before this was wired.
    this.stats ??= setInterval(() => this.report(), STATS_MS);
    this.stats.unref?.();
    source.on("budget", (notice) => {
      if (!this.viewers.size) return;
      this.log(
        `[live] battery budget elapsed with ${this.viewers.size} viewer(s) watching — extending`,
      );
      notice.extend();
    });
  }

  /**
   * What this stream has actually moved, while it is moving it.
   *
   * A Homey Pro ended the app with the off-heap number climbing ~10 MB a minute through a stream that
   * played correctly the whole time. Nothing in the log separated the two things that produce that: a
   * backlog this app is holding, or allocation churn it is only passing through. `queued` is the first,
   * `external` the second, and one line carrying both settles it rather than reasoning about it.
   */
  private report(): void {
    if (!this.viewers.size) return;
    let frames = 0;
    let bytes = 0;
    let queued = 0;
    for (const viewer of this.viewers) {
      frames += viewer.frames;
      bytes += viewer.bytes;
      queued += viewer.queued();
    }
    this.log(
      `[live] ${this.viewers.size} viewer(s): ${frames} frame(s), ${Math.round(bytes / 1024 / 1024)} MB sent, ` +
        `${Math.round(queued / 1024)} KiB queued, ${memory().externalMb} MB off-heap`,
    );
  }

  /**
   * Close the pull and drop whoever is watching.
   *
   * An open still in flight is left in `starting`: a viewer arriving now shares it rather than
   * opening a second pull, and {@link start} stops the source itself if nobody is left when it lands.
   */
  stop(why: string): void {
    if (this.stats) clearInterval(this.stats);
    this.stats = undefined;
    if (this.source) this.starting = undefined;
    this.init = undefined;
    this.sets = {};
    this.geometry = undefined;
    this.held = 0;
    this.codec = undefined;
    this.reported = undefined;
    try {
      this.source?.stop();
    } catch {
      /* a pull that will not close is not worth failing a teardown for */
    }
    this.source = undefined;
    if (this.viewers.size)
      this.log(`[live] ${why} — dropping ${this.viewers.size} viewer(s)`);
    for (const viewer of this.viewers) viewer.end();
    this.viewers.clear();
  }

  /**
   * One access unit from the camera.
   *
   * The keyframe flag the stream carries is not trusted: a viewer primed on a delta frame decodes
   * garbage, so the NAL types decide (`lib/fmp4.ts`).
   */
  private onFrame(frame: LiveFrame): void {
    if (frame.codec && frame.codec !== this.reported) {
      this.reported = frame.codec;
      this.onCodec?.(frame.codec);
    }
    if (!this.viewers.size) return;
    const nals = parseAnnexB(frame.data);
    const keyframe = isKeyframe(nals, this.codec);

    if (this.format === "raw") {
      // Annex-B straight through, start codes and parameter sets included: a raw demuxer is handed the
      // bytes the camera sent. A viewer still has to begin on a keyframe, or it decodes garbage.
      for (const viewer of [...this.viewers]) {
        if (!viewer.primed) {
          if (!keyframe) continue;
          viewer.primed = true;
        }
        this.push(viewer, frame.data, keyframe, frame);
      }
      return;
    }

    this.codec ??= detectCodec(nals);
    if (!this.codec) return; // nothing identifiable yet — a P-frame before any parameter set

    if (!this.init) {
      if (!keyframe) return;
      this.buildInitFrom(nals, frame);
      if (!this.init) return;
    }

    const sample = toLengthPrefixed(nals, this.codec);
    if (!sample.length) return; // a frame that was nothing but parameter sets
    for (const viewer of [...this.viewers]) {
      if (!viewer.primed) {
        if (!keyframe) continue;
        viewer.write(this.init);
        viewer.primed = true;
      }
      this.push(
        viewer,
        viewer.session.fragment(sample, FRAME_MS, keyframe),
        keyframe,
      );
    }
  }

  /** Collect parameter sets and wait for the geometry to hold before pinning an init segment. */
  private buildInitFrom(nals: Buffer[], frame: LiveFrame): void {
    const found = collectParameterSets(nals, this.codec!);
    this.sets = { ...this.sets, ...found };
    const size = geometryOf(frame);
    if (!size) return;
    if (
      this.geometry &&
      this.geometry.width === size.width &&
      this.geometry.height === size.height
    ) {
      this.held += 1;
    } else {
      this.geometry = size;
      this.held = 1;
    }
    if (this.held < SETTLE_KEYFRAMES) return;
    if (!this.sets.sps || !this.sets.pps) return;
    if (this.codec === "hevc" && !this.sets.vps) return;
    try {
      this.init = buildInit({
        codec: this.codec!,
        ...this.geometry,
        ...this.sets,
      });
      this.log(
        `[live] ${this.codec} ${this.geometry.width}x${this.geometry.height} — init segment pinned`,
      );
    } catch (err) {
      this.log(
        `[live] cannot describe this stream: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.stop("undescribable stream");
    }
  }

  /**
   * Write, or start dropping when the socket cannot keep up.
   *
   * A dropping viewer resumes at the first keyframe that finds its queue drained below
   * {@link RESUME_BACKLOG}; until then every frame is dropped, keyframes included.
   *
   * `raw` is the camera's own frame when `chunk` is exactly that, and the first one a viewer is handed
   * is described in the log: a player that hangs up on its first bytes has judged the head of the
   * stream, and only the shape of that head says what it saw.
   */
  private push(viewer: Viewer, chunk: Buffer, keyframe: boolean, raw?: LiveFrame): void {
    if (viewer.dropping) {
      if (!keyframe || viewer.queued() > RESUME_BACKLOG) return;
      viewer.dropping = false;
    }
    viewer.write(chunk);
    viewer.frames++;
    viewer.bytes += chunk.length;
    // The first write is the answer to "does Homey pull this at all"; everything after is noise.
    if (viewer.frames === 1) {
      this.log(`[live] first ${this.format} bytes written to a viewer`);
      if (raw)
        this.log(
          `[live] that first frame: declared ${raw.codec ?? "no codec"}, ${describeAccessUnit(raw.data)}`,
        );
    }
    if (viewer.queued() > MAX_BACKLOG) {
      viewer.dropping = true;
      this.log(
        `[live] a viewer is behind (${viewer.queued()} B queued) — dropping to the next keyframe`,
      );
    }
  }
}

/**
 * The geometry a frame declares.
 *
 * The P2P video header carries width and height, which is why the init segment does not have to
 * decode an SPS to find them. A frame that states neither is not usable as the settling point.
 */
function geometryOf(
  frame: LiveFrame,
): { width: number; height: number } | undefined {
  const { width, height } = frame as LiveFrame & {
    width?: number;
    height?: number;
  };
  return width && height ? { width, height } : undefined;
}

/**
 * A loopback HTTP server that turns live P2P streams into URLs.
 *
 * One server for every camera: a port is a scarce, visible thing on a shared host, and one is enough.
 * Paths are unguessable rather than named after a device, because anything on the host's loopback can
 * reach them and a camera stream is not something to hand out on a predictable URL.
 */
export class LiveEgress {
  private server?: Server;
  private readonly feeds = new Map<string, Feed>();

  constructor(
    private readonly format: EgressFormat,
    private readonly log: (message: string) => void = () => {},
  ) {}

  /** Start listening, and answer the base URL. Idempotent. */
  async listen(): Promise<string> {
    if (this.server) return this.base();
    const server = createServer((req, res) => {
      const feed = this.feeds.get(
        (req.url ?? "").replace(/^\//, "").split("?")[0] ?? "",
      );
      if (!feed) {
        // Worth a line: a pull for a path this app never published is Homey reaching a stale
        // registration, which reads exactly like "Homey never pulled" if it is swallowed.
        this.log(`[live] 404 — nothing published at ${req.url ?? "/"}`);
        res.writeHead(404).end();
        return;
      }
      this.log(`[live] a player connected (${this.format})`);
      res.writeHead(200, {
        "content-type": this.format === "fmp4" ? "video/mp4" : "video/H264",
        "cache-control": "no-store",
        connection: "close",
      });
      const viewer: Viewer = {
        write: (chunk) => res.write(chunk),
        // BOTH buffers, because the backlog moves between them. `res.writableLength` drains to zero as
        // soon as a chunk is handed to the socket, and a player that reads slower than the camera sends
        // piles up in the SOCKET's write queue instead — unbounded, invisible to the response object,
        // and made of retained Buffers. Reading only the response is how a stream that plays perfectly
        // well climbed ~10 MB a minute until the watchdog ended the app.
        queued: () => res.writableLength + (res.socket?.writableLength ?? 0),
        end: () => res.end(),
        session: new Fmp4Session(),
        primed: false,
        dropping: false,
        since: Date.now(),
        frames: 0,
        bytes: 0,
      };
      // How the player LEFT is the useful signal. Connected and gone in a second having taken
      // megabytes means the frontend would not demux what it was handed — try the other format.
      const detach = (): void => {
        if (!feed.has(viewer)) return;
        this.log(
          `[live] the player left after ${Math.round((Date.now() - viewer.since) / 100) / 10}s — ` +
            `${viewer.frames} frame(s), ${Math.round(viewer.bytes / 1024)} KiB`,
        );
        feed.detach(viewer);
      };
      res.on("close", detach);
      res.on("error", detach);
      // One retry, and only for the one failure this app can clear itself: another camera of ours
      // still holding the station. Reactive rather than pre-emptive, so a camera on a DIFFERENT
      // station — which this layer cannot tell apart — is never stopped for nothing.
      feed
        .attach(viewer)
        .catch(async (err: unknown) => {
          // A player that left while the station was refusing gets no retry: its `close` has already
          // fired, so re-attaching it would hold the pull open for nobody, with nothing to detach it.
          if (!isStationBusy(err) || res.destroyed || !this.yieldStation(feed)) throw err;
          return feed.attach(viewer);
        })
        .catch((err: unknown) => {
          this.log(
            `[live] could not start the stream: ${err instanceof Error ? err.message : String(err)}`,
          );
          res.end();
        });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      // Loopback only. Nothing outside this Homey has any business reaching a camera stream, and
      // Homey's own proxy runs on the same host.
      server.listen(0, "127.0.0.1", () => resolve());
    });
    server.unref();
    this.server = server;
    this.log(`[live] serving ${this.format} on ${this.base()}`);
    return this.base();
  }

  /**
   * Stop every OTHER camera this app is streaming, so the one just asked for can take the station.
   *
   * A station serves one camera at a time, and the SDK deliberately leaves this call to its owner:
   * whether taking the channel from a sibling is wanted depends on who is attached to each pull,
   * which a single stream cannot see and this can. The newest request wins — someone opening a tile
   * is asking for that camera now, and the tile they left is no longer being looked at.
   *
   * Answers whether anything was actually stopped, so a failure with nothing to free is reported
   * rather than retried into the same wall.
   */
  private yieldStation(to: Feed): boolean {
    let freed = false;
    for (const feed of this.feeds.values()) {
      if (feed === to || !feed.running) continue;
      feed.stop("another camera was opened, and a station serves one at a time");
      freed = true;
    }
    return freed;
  }

  /**
   * Offer one camera at an unguessable path, and answer the URL to play it from.
   *
   * `onCodec` hears the codec the camera's frames carry: on the first frame of every pull, and again
   * whenever it changes within one.
   */
  async publish(
    open: () => Promise<LiveSource>,
    onCodec?: (codec: string) => void,
  ): Promise<string> {
    const base = await this.listen();
    const path = randomUUID();
    this.feeds.set(path, new Feed(open, this.format, this.log, onCodec));
    return `${base}/${path}`;
  }

  /**
   * Close the pull behind ONE published URL, dropping whoever is watching it.
   *
   * `close()` ends everything and `yieldStation` ends a rival, but a camera can also stop deserving its
   * own pull: switched off while someone is watching, it is opened, encoding, and showing a picture the
   * person just said to stop. The URL is the only handle a caller holds, so it is what this takes.
   *
   * Silent when nothing is serving that URL — a feed that is registered but never opened, or already
   * stopped, is the ordinary case and not worth a line.
   */
  stopFeed(url: string, why: string): void {
    const feed = this.feeds.get(url.slice(url.lastIndexOf('/') + 1));
    if (feed?.running) feed.stop(why);
  }

  /** Stop the pull behind one published URL and forget it — its camera is gone or was re-registered. */
  unpublish(url: string): void {
    const path = url.slice(url.lastIndexOf('/') + 1);
    this.feeds.get(path)?.stop("the camera was unpublished");
    this.feeds.delete(path);
  }

  /** Stop serving, and close every pull. */
  close(): void {
    for (const feed of this.feeds.values()) feed.stop("the app is closing");
    this.feeds.clear();
    this.server?.close();
    this.server = undefined;
  }

  private base(): string {
    const address = this.server?.address() as AddressInfo | null;
    return `http://127.0.0.1:${address?.port ?? 0}`;
  }
}
