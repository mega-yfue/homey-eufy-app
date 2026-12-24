import { test } from 'vitest';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fork } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LiveEgress } from '../lib/live-egress.js';
import { nodeBinary, StreamHost, type WorkerProcess } from '../lib/stream-host.js';
import { runWorker, type FromWorker, type ToWorker } from '../lib/stream-worker.js';
import type { LiveFrame, LiveSource } from '../lib/snapshot.js';

/**
 * The stream worker and its host, joined by an in-memory channel in place of a forked process. What
 * is asserted is the promise the host makes: a URL plays from the worker, the app still decides
 * whether a camera may be opened, and the same URL plays from this process once the worker is given up on.
 */

const KEYFRAME = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1e, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 0, 1, 0x65, 0x11, 0x22]);

/** A live source that sends one keyframe to whoever starts listening. */
function source(): LiveSource {
  const emitter = new EventEmitter();
  return {
    stop: () => {},
    on(event: string, listener: (frame: LiveFrame) => void) {
      emitter.on(event, listener);
      if (event === 'video') setImmediate(() => emitter.emit('video', { keyframe: true, data: KEYFRAME, codec: 'h264' }));
      return this;
    },
  } as LiveSource;
}

/** A worker "process": `runWorker` on the far end of two emitters. */
function worker(login = 'ok'): { process: WorkerProcess; opened: string[]; sessions: unknown[] } {
  const toWorker = new EventEmitter();
  const fromWorker = new EventEmitter();
  const opened: string[] = [];
  const sessions: unknown[] = [];
  runWorker(
    {
      send: (message: FromWorker) => setImmediate(() => fromWorker.emit('message', message)),
      on: (_event, listener) => toWorker.on('message', listener),
    },
    (options) => ({
      login: async () => {
        sessions.push((options.store as { load(): unknown }).load());
        return { status: login };
      },
      getDevice: async (sn) => ({
        camera: () => ({
          live: async () => {
            opened.push(sn);
            return source();
          },
        }),
      }),
    }),
  );
  const process = {
    send: (message: ToWorker) => setImmediate(() => toWorker.emit('message', message)),
    on: (event: string, listener: (message: never) => void) => fromWorker.on(event, listener),
    kill: () => fromWorker.emit('exit'),
  } as unknown as WorkerProcess;
  return { process, opened, sessions };
}

/** The first bytes a URL serves, or the status it refused with. */
function firstBytes(url: string): Promise<Buffer | number> {
  return new Promise((resolve, reject) => {
    const request = get(url, (res) => {
      if (res.statusCode !== 200) return void resolve(res.statusCode ?? 0);
      res.once('data', (chunk: Buffer) => {
        request.destroy();
        resolve(chunk);
      });
      res.once('end', () => resolve(0));
    });
    request.on('error', (err) => reject(err));
  });
}

const host = (start: () => WorkerProcess, inProcess = new LiveEgress()) =>
  new StreamHost({
    start,
    init: () => ({ options: { email: 'someone@example.com' }, session: { authToken: 'held' } }),
    saveSession: () => {},
    inProcess,
    log: () => {},
    readyMs: 2000,
  });

test('a published camera plays from the worker, signed in from the session the app holds', async () => {
  const far = worker();
  const streams = host(() => far.process);
  const inProcessOpens: string[] = [];
  const url = await streams.publish({
    sn: 'T0000P0000000000',
    allowed: () => {},
    open: async () => {
      inProcessOpens.push('here');
      return source();
    },
  });
  const bytes = await firstBytes(url);
  assert.ok(Buffer.isBuffer(bytes) && bytes.includes(KEYFRAME.subarray(0, 8)));
  assert.deepEqual(far.opened, ['T0000P0000000000']);
  assert.deepEqual(far.sessions, [{ authToken: 'held' }]);
  assert.deepEqual(inProcessOpens, []);
  streams.close();
});

test('the app still decides whether the camera may be opened', async () => {
  const far = worker();
  const streams = host(() => far.process);
  const url = await streams.publish({
    sn: 'T0000P0000000000',
    allowed: () => {
      throw new Error('the camera is off');
    },
    open: async () => source(),
  });
  assert.equal(Buffer.isBuffer(await firstBytes(url)), false);
  assert.deepEqual(far.opened, []);
  streams.close();
});

test('a worker that will not start hands the same URL to this process', async () => {
  let starts = 0;
  const inProcess = new LiveEgress();
  const streams = host(() => {
    starts += 1;
    throw new Error('spawn EACCES');
  }, inProcess);
  const opens: string[] = [];
  const publication = { sn: 'T0000P0000000000', allowed: () => {}, open: async () => (opens.push('here'), source()) };
  // Each publish is one attempt; the third failure is where the app takes the work back.
  const urls = [await streams.publish(publication), await streams.publish(publication), await streams.publish(publication)];
  assert.equal(starts, 3);
  for (const url of urls) assert.ok(Buffer.isBuffer(await firstBytes(url)));
  assert.equal(opens.length, 3);
  assert.equal(await streams.capture('T0000P0000000000'), undefined);
  inProcess.close();
});

test('a worker whose process cannot be spawned hands the same URL to this process', async () => {
  // fork() does not throw for a missing binary: the child emits 'error' a tick later.
  const inProcess = new LiveEgress();
  const streams = host(() => {
    const child = new EventEmitter();
    setImmediate(() => child.emit('error', new Error('spawn node ENOENT')));
    return { send: () => {}, on: (event: string, listener: () => void) => child.on(event, listener), kill: () => {} } as unknown as WorkerProcess;
  }, inProcess);
  const publication = { sn: 'T0000P0000000000', allowed: () => {}, open: async () => source() };
  const urls = [await streams.publish(publication), await streams.publish(publication), await streams.publish(publication)];
  for (const url of urls) assert.ok(Buffer.isBuffer(await firstBytes(url)));
  inProcess.close();
});

test('a worker that cannot sign in counts as a failed start', async () => {
  const far = worker('captcha');
  const logs: string[] = [];
  const streams = new StreamHost({
    start: () => far.process,
    init: () => ({ options: {}, session: null }),
    saveSession: () => {},
    inProcess: new LiveEgress(),
    log: (message) => logs.push(message),
    readyMs: 2000,
  });
  assert.equal(await streams.capture('T0000P0000000000'), undefined);
  assert.ok(logs.some((line) => line.includes('sign-in answered captcha')));
  streams.close();
});

test('the worker is forked from /proc/self/exe only when the node path is not on disk', () => {
  const on = (...paths: string[]) => (path: string) => paths.includes(path);
  assert.equal(nodeBinary(on('/usr/bin/node', '/proc/self/exe'), '/usr/bin/node'), '/usr/bin/node');
  assert.equal(nodeBinary(on('/proc/self/exe'), '/usr/local/bin/node'), '/proc/self/exe');
  assert.equal(nodeBinary(on(), '/usr/local/bin/node'), '/usr/local/bin/node');
});

test.runIf(process.platform === 'linux')('a child forked from /proc/self/exe runs and answers over IPC', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fork-'));
  const script = join(dir, 'child.mjs');
  writeFileSync(script, "process.send('up', () => process.exit(0));");
  const child = fork(script, [], { serialization: 'advanced', execPath: '/proc/self/exe' });
  assert.equal(await new Promise((resolve, reject) => child.once('message', resolve).once('error', reject)), 'up');
});
