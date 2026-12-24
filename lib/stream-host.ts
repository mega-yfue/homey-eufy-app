/**
 * The app's side of the stream worker (lib/stream-worker.ts): starts it, tells it which cameras to
 * serve, and takes the work back if it will not run.
 *
 * The app picks the port and every path, so a URL handed to Homey stays good across a worker that is
 * restarted and across the fallback: after {@link MAX_FAILURES} the in-process egress binds the same
 * port and publishes the same paths, which is exactly what the app did before there was a worker.
 */
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import type { LiveEgress } from './live-egress.js';
import type { LiveSource } from './snapshot.js';
import type { Still } from './still.js';
import type { Channel, FromWorker, ToWorker } from './stream-worker.js';

/** A started worker: the channel, plus how to hear it end and how to end it. */
export interface WorkerProcess extends Channel<FromWorker, ToWorker> {
  on(event: 'message', listener: (message: FromWorker) => void): unknown;
  on(event: 'exit', listener: () => void): unknown;
  /** A process that could not be spawned, or a message that could not be sent. Unheard, it ends the app. */
  on(event: 'error', listener: (err: Error) => void): unknown;
  kill(): unknown;
}

export interface StreamHostOptions {
  /** Start the worker process. May throw: a host that forbids children is the fallback's first case. */
  start(): WorkerProcess;
  /** The client options and saved session the worker signs in with, or nothing when signed out. */
  init(): { options: Record<string, unknown>; session: object | null } | undefined;
  /** The worker saved the shared session (or cleared it, with `null`). */
  saveSession(record: object | null): void;
  /** What serves the streams when the worker cannot. */
  inProcess: LiveEgress;
  log(message: string): void;
  /** How long a worker gets to sign in and listen. */
  readyMs?: number;
}

interface Publication {
  sn: string;
  /** Throws, with the message to show, when the camera must not be opened now. */
  allowed(): void;
  /** The in-process pull, for the fallback. */
  open(): Promise<LiveSource>;
  onCodec?(codec: string): void;
}

/** Worker starts that may fail before the app serves the streams itself. */
const MAX_FAILURES = 3;

/**
 * The Node binary a worker can be forked from.
 *
 * On a Homey Pro `process.execPath` names a path that is not on disk (see lib/ffmpeg.ts), so a plain
 * `fork` fails with ENOENT. `/proc/self/exe` is the kernel's own handle on the binary this process is
 * running, and it executes whether or not that binary has a path in this namespace.
 */
export function nodeBinary(exists: (path: string) => boolean = existsSync, execPath = process.execPath): string {
  // shortcut: unproven on a host with no /proc or no dynamic loader on disk, where the fork still fails and
  // the streams stay in-process as before; ship a self-contained worker binary if a report shows that.
  return !exists(execPath) && exists('/proc/self/exe') ? '/proc/self/exe' : execPath;
}

/** A port free on every interface. Released at once, so the worker (or the fallback) can bind it. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => probe.once('error', reject).listen(0, '0.0.0.0', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

export class StreamHost {
  private readonly publications = new Map<string, Publication>();
  private readonly captures = new Map<number, (message: Extract<FromWorker, { type: 'still' }>) => void>();
  private worker?: WorkerProcess;
  private starting?: Promise<boolean>;
  private port?: number;
  private failures = 0;
  private fallen = false;
  private closed = false;
  private nextCapture = 0;

  constructor(private readonly opts: StreamHostOptions) {}

  /** Offer one camera, and answer the URL to play it from — the worker's, or this process's. */
  async publish(publication: Publication): Promise<string> {
    const path = randomUUID();
    this.publications.set(path, publication);
    if (await this.up()) this.worker?.send({ type: 'publish', path, sn: publication.sn });
    else await this.publishInProcess(path, publication);
    return `http://127.0.0.1:${this.port}/${path}`;
  }

  /** Close the pull behind one URL, dropping whoever is watching it. */
  stopFeed(url: string, why: string): void {
    if (this.fallen) this.opts.inProcess.stopFeed(url, why);
    else this.worker?.send({ type: 'stop', path: pathOf(url), why });
  }

  /** Stop the pull behind one URL and forget it. */
  unpublish(url: string): void {
    this.publications.delete(pathOf(url));
    if (this.fallen) this.opts.inProcess.unpublish(url);
    else this.worker?.send({ type: 'unpublish', path: pathOf(url) });
  }

  /**
   * A still of `sn`, taken in the worker. `undefined` when there is no worker to ask, which tells the
   * caller to capture in this process as it always has.
   */
  async capture(sn: string): Promise<Still | { unsupported: string } | undefined> {
    if (!(await this.up())) return undefined;
    const id = this.nextCapture++;
    const answer = await new Promise<Extract<FromWorker, { type: 'still' }>>((resolve) => {
      this.captures.set(id, resolve);
      this.worker?.send({ type: 'capture', id, sn });
    });
    if (answer.jpeg) return { jpeg: Buffer.from(answer.jpeg), width: answer.width ?? 0, height: answer.height ?? 0 };
    if (answer.unsupported) return { unsupported: answer.error ?? 'unsupported stream' };
    throw new Error(answer.error ?? 'the stream worker took no still');
  }

  /** The app saved the shared session: the worker's next recovery must find it. */
  sessionChanged(record: object | null): void {
    this.worker?.send({ type: 'session', record });
  }

  close(): void {
    this.closed = true;
    this.worker?.kill();
    this.worker = undefined;
  }

  /** Whether a worker is up, starting one if not. `false` once the app serves the streams itself. */
  private up(): Promise<boolean> {
    if (this.fallen || this.closed) return Promise.resolve(false);
    if (this.worker) return Promise.resolve(true);
    return (this.starting ??= this.start().finally(() => (this.starting = undefined)));
  }

  private async start(): Promise<boolean> {
    this.port ??= await freePort();
    const init = this.opts.init();
    let worker: WorkerProcess | undefined;
    try {
      if (!init) throw new Error('not signed in');
      const started = (worker = this.opts.start());
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('did not come up in time')), this.opts.readyMs ?? 60_000);
        started.on('error', (err) => reject(err));
        started.on('exit', () => reject(new Error('exited before it was ready')));
        started.on('message', (message) => {
          if (message.type === 'ready') resolve();
          else if (message.type === 'failed') reject(new Error(message.error));
          else this.heard(message);
          if (message.type === 'ready' || message.type === 'failed') clearTimeout(timer);
        });
        started.send({ type: 'init', ...init, port: this.port! });
      });
      started.on('exit', () => this.ended(started));
      this.worker = started;
      this.opts.log(`[stream-worker] up on port ${this.port}; live pulls run outside this process`);
      for (const [path, { sn }] of this.publications) started.send({ type: 'publish', path, sn });
      return true;
    } catch (err) {
      worker?.kill();
      return this.failed(err instanceof Error ? err.message : String(err));
    }
  }

  /** A worker that had been serving went away. */
  private ended(worker: WorkerProcess): void {
    if (this.worker !== worker || this.closed) return;
    this.worker = undefined;
    for (const answer of this.captures.values()) answer({ type: 'still', id: -1, error: 'the stream worker ended' });
    this.captures.clear();
    // Publications are URLs Homey already holds: bring something up behind them without being asked.
    void this.failed('ended while serving').then((fell) => !fell && this.publications.size > 0 && this.up());
  }

  /** Count a failure, and take the work back for good once there have been too many. Answers `false`. */
  private async failed(why: string): Promise<boolean> {
    this.failures += 1;
    this.opts.log(`[stream-worker] ${why} (${this.failures}/${MAX_FAILURES})`);
    if (this.failures < MAX_FAILURES || this.fallen) return false;
    this.fallen = true;
    this.opts.log('[stream-worker] giving up on it; live pulls run in this process from here on');
    for (const [path, publication] of this.publications) await this.publishInProcess(path, publication);
    return false;
  }

  private async publishInProcess(path: string, { allowed, open, onCodec }: Publication): Promise<void> {
    await this.opts.inProcess.listen(this.port);
    await this.opts.inProcess.publish(
      () => {
        allowed();
        return open();
      },
      onCodec,
      path,
    );
  }

  private heard(message: FromWorker): void {
    switch (message.type) {
      case 'log':
        this.opts.log(`[stream-worker] ${message.message}`);
        break;
      case 'session':
        this.opts.saveSession(message.record);
        break;
      case 'codec':
        this.publications.get(message.path)?.onCodec?.(message.codec);
        break;
      case 'allow': {
        let error: string | undefined;
        try {
          const publication = this.publications.get(message.path);
          if (!publication) throw new Error('nothing is published at this path');
          publication.allowed();
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
        this.worker?.send({ type: 'allowed', id: message.id, error });
        break;
      }
      case 'still':
        this.captures.get(message.id)?.(message);
        this.captures.delete(message.id);
        break;
    }
  }
}

const pathOf = (url: string): string => url.slice(url.lastIndexOf('/') + 1);
