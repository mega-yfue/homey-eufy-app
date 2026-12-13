/**
 * The live pull, in a process of its own.
 *
 * Homey counts an app's memory against a 150 MB limit, and does not count its children. The first
 * live pull costs this app about 24 MB that never comes back (docs/plan/04-media.md), which is most
 * of what is left. So the pull, the frames and the HTTP server that hands them to Homey's player can
 * live here instead: a second SDK client, signed in from the session the app already holds, with no
 * realtime channels and no polling. The app keeps the port and the paths; this process keeps the video.
 *
 * It shares the app's session store over the channel, which is the arrangement the SDK's own recovery
 * is written for: a client whose token is rejected adopts the one the store holds before it spends a
 * login. Both present the same device identity, so neither displaces the other.
 */
import { pathToFileURL } from 'node:url';
import { EufyMega, LoginStatus } from '@mega-yfue/eufy-sdk';
import { LiveEgress } from './live-egress.js';
import { UnsupportedStreamError, captureStill, type LiveSource } from './snapshot.js';

/** What the app sends. */
export type ToWorker =
  | { type: 'init'; options: Record<string, unknown>; session: object | null; port: number }
  | { type: 'session'; record: object | null }
  | { type: 'publish'; path: string; sn: string }
  | { type: 'stop'; path: string; why: string }
  | { type: 'unpublish'; path: string }
  | { type: 'allowed'; id: number; error?: string }
  | { type: 'capture'; id: number; sn: string };

/** What this process answers. */
export type FromWorker =
  | { type: 'ready' }
  | { type: 'failed'; error: string }
  | { type: 'log'; message: string }
  | { type: 'session'; record: object | null }
  | { type: 'codec'; path: string; codec: string }
  /** A viewer arrived at `path`: may its camera be opened? Answered with `allowed`. */
  | { type: 'allow'; id: number; path: string }
  | { type: 'still'; id: number; jpeg?: Buffer; width?: number; height?: number; error?: string; unsupported?: boolean };

/** The two ends of the channel, as `process` and a forked child both offer them. */
export interface Channel<In, Out> {
  send(message: Out): unknown;
  on(event: 'message', listener: (message: In) => void): unknown;
}

/** The SDK client, narrowed to what a pull needs. */
interface PullClient {
  login(): Promise<{ status: string }>;
  getDevice(sn: string): Promise<{ camera?(): { live?(): Promise<unknown> } | undefined }>;
}

/** Serve the app's requests on `channel`. Split from the entry point so a test can drive it. */
export function runWorker(
  channel: Channel<ToWorker, FromWorker>,
  createClient: (options: Record<string, unknown>) => PullClient = (options) => new EufyMega(options as never) as unknown as PullClient,
): void {
  const log = (message: string): void => void channel.send({ type: 'log', message });
  const egress = new LiveEgress(log);
  const asks = new Map<number, (error?: string) => void>();
  let session: object | null = null;
  let eufy: PullClient | undefined;
  let nextAsk = 0;

  const live = async (sn: string): Promise<LiveSource> => {
    const camera = (await eufy!.getDevice(sn)).camera?.();
    if (!camera?.live) throw new Error('this camera has no live source');
    return (await camera.live()) as LiveSource;
  };
  /** Ask the app whether the camera behind `path` may be opened now; it knows what was switched off. */
  const allowed = (path: string): Promise<void> =>
    new Promise((resolve, reject) => {
      const id = nextAsk++;
      asks.set(id, (error) => (error === undefined ? resolve() : reject(new Error(error))));
      channel.send({ type: 'allow', id, path });
    });

  const init = async (message: Extract<ToWorker, { type: 'init' }>): Promise<void> => {
    session = message.session;
    const relay = (prefix: string) => (text: string) => log(`${prefix} ${text}`);
    eufy = createClient({
      ...message.options,
      // The app owns events, state and polling. This client only ever opens a pull.
      autoRealtime: false,
      pollMs: 0,
      storedSnapshotCache: false,
      logger: { debug: () => {}, info: relay('[sdk]'), warn: relay('[sdk] warn:'), error: relay('[sdk] error:') },
      store: {
        load: () => session,
        save: (record: object) => {
          session = record;
          channel.send({ type: 'session', record });
        },
        clear: () => {
          session = null;
          channel.send({ type: 'session', record: null });
        },
      },
    });
    const result = await eufy.login();
    // A captcha or a 2FA step is the app's to show; here it only means this process cannot help.
    if (result.status !== LoginStatus.Ok) throw new Error(`sign-in answered ${result.status}`);
    await egress.listen(message.port);
    channel.send({ type: 'ready' });
  };

  const capture = async (id: number, sn: string): Promise<void> => {
    try {
      const still = await captureStill(() => live(sn), undefined, log);
      channel.send({ type: 'still', id, jpeg: still.jpeg, width: still.width, height: still.height });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      channel.send({ type: 'still', id, error, unsupported: err instanceof UnsupportedStreamError });
    }
  };

  channel.on('message', (message) => {
    switch (message.type) {
      case 'init':
        init(message).catch((err: unknown) =>
          channel.send({ type: 'failed', error: err instanceof Error ? err.message : String(err) }),
        );
        break;
      case 'session':
        session = message.record;
        break;
      case 'publish': {
        const { path, sn } = message;
        void egress.publish(
          async () => {
            await allowed(path);
            return live(sn);
          },
          (codec) => void channel.send({ type: 'codec', path, codec }),
          path,
        );
        break;
      }
      case 'stop':
        egress.stopFeed(`/${message.path}`, message.why);
        break;
      case 'unpublish':
        egress.unpublish(`/${message.path}`);
        break;
      case 'allowed':
        asks.get(message.id)?.(message.error);
        asks.delete(message.id);
        break;
      case 'capture':
        void capture(message.id, message.sn);
        break;
    }
  });
}

// Run only as the forked child, never when the app or a test imports the types above.
if (process.send && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The app is gone: so is the reason to hold a session and a port.
  process.on('disconnect', () => process.exit(0));
  runWorker({
    send: (message) => process.send!(message),
    on: (_event, listener) => process.on('message', listener as (message: unknown) => void),
  });
}
