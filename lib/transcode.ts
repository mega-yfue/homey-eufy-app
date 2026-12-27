/**
 * An RTSP stream converted to steady 1080p H.264 by an `ffmpeg` child, as a source `lib/live-egress.ts` serves.
 *
 * A HomeBase can send 4K, or go from 1080p to 4K within a stream, whatever the camera's quality settings
 * say, and a player that cannot show 4K stays black. The size is part of how the video is coded, so only
 * decoding and coding it again changes it.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { redactUrl } from './rtsp.js';
import type { LiveFrame, LiveSource } from './snapshot.js';

/** An access unit delimiter: with `aud=1` x264 opens every picture with one. */
const DELIMITER = Buffer.from([0, 0, 0, 1, 9]);

/** How often a running conversion says whether it keeps up. */
const REPORT_MS = 30_000;

/** Cuts an Annex-B byte stream into pictures at its access unit delimiters. */
export class AccessUnitSplitter {
  private rest: Buffer = Buffer.alloc(0);

  constructor(private readonly onUnit: (unit: Buffer) => void) {}

  push(chunk: Buffer): void {
    // A delimiter can straddle two chunks, so the search resumes just before the new bytes.
    let from = Math.max(1, this.rest.length - DELIMITER.length + 1);
    this.rest = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    for (let at = this.rest.indexOf(DELIMITER, from); at >= 0; at = this.rest.indexOf(DELIMITER, from)) {
      this.onUnit(this.rest.subarray(0, at));
      this.rest = this.rest.subarray(at);
      from = 1;
    }
  }
}

/** The `ffmpeg` arguments that turn `url` into 1080p H.264 on stdout and progress on stderr. */
export function transcodeArgs(url: string): string[] {
  return [
    '-nostdin', '-loglevel', 'error', '-nostats', '-progress', 'pipe:2',
    '-fflags', 'nobuffer', '-rtsp_transport', 'tcp',
    '-i', url,
    '-map', '0:v:0', '-an',
    '-vf', "scale='min(1920,iw)':-2:flags=fast_bilinear,format=yuv420p",
    '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', 'baseline',
    '-b:v', '2M', '-maxrate', '2M', '-bufsize', '2M', '-g', '30', '-x264-params', 'aud=1',
    '-f', 'h264', 'pipe:1',
  ];
}

/**
 * Convert `url` until stopped.
 *
 * The camera ends its stream every few minutes and the RTSP relay keeps its address across the restart, so
 * a child that ends after delivering pictures is started again. One that delivered none ends the source.
 */
export function openTranscode(binary: string, url: string, log: (message: string) => void): LiveSource {
  const events = new EventEmitter();
  let child: ChildProcess | undefined;
  let stopped = false;

  const start = (): void => {
    const startedAt = Date.now();
    let pictures = 0;
    let reported = { at: startedAt, pictures: 0 };
    let problem = '';
    const splitter = new AccessUnitSplitter((data) => {
      if (stopped) return;
      if (!pictures++) log(`[transcode] first 1080p picture after ${Date.now() - startedAt} ms`);
      const frame: LiveFrame = { keyframe: false, data, codec: 'h264' };
      events.emit('video', frame);
    });
    // Pipes only: this host has no /dev/null to ignore into (see lib/ffmpeg.ts).
    const running = spawn(binary, transcodeArgs(url), { stdio: 'pipe', cwd: '/' });
    child = running;
    running.stdin.on('error', () => undefined);
    running.stdin.end();
    running.stdout.on('data', (chunk: Buffer) => splitter.push(chunk));
    running.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      for (const line of text.split('\n')) {
        if (line.trim() && !/^\w+=/.test(line)) problem = redactUrl(line.trim()).slice(0, 200);
      }
      const now = Date.now();
      if (now - reported.at < REPORT_MS) return;
      const fps = ((pictures - reported.pictures) * 1000) / (now - reported.at);
      log(`[transcode] ${fps.toFixed(1)} pictures/s over the last ${Math.round((now - reported.at) / 1000)} s`);
      reported = { at: now, pictures };
    });
    running.once('error', (err) => {
      problem = String(err);
    });
    running.once('close', (code) => {
      if (stopped) return;
      log(`[transcode] ffmpeg ended (${code}) after ${pictures} picture(s)${problem ? `: ${problem}` : ''}`);
      if (pictures) return start();
      stopped = true;
      events.emit('stop');
    });
  };

  start();
  return Object.assign(events, {
    stop: () => {
      stopped = true;
      child?.kill('SIGKILL');
    },
  }) as unknown as LiveSource;
}
