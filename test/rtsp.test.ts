import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:net';
import {
  CANDIDATE_PATHS,
  describeStatus,
  discoverPath,
  generateCredentials,
  isServed,
  redactUrl,
  rtspUrl,
  whyNoPath,
} from '../lib/rtsp.js';

/** A listener that speaks just enough RTSP to answer a DESCRIBE. */
async function fakeRtsp(reply: (path: string) => string | undefined): Promise<{ port: number; server: Server }> {
  const server = createServer((socket) => {
    socket.on('data', (chunk) => {
      const path = /^DESCRIBE rtsp:\/\/[^/]+(\S*) RTSP/.exec(chunk.toString())?.[1] ?? '';
      const answer = reply(path);
      if (answer === undefined) return void socket.destroy();
      socket.end(`RTSP/1.0 ${answer}\r\nCSeq: 1\r\n\r\n`);
    });
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
  return { port, server };
}

test('credentials are 16 URL-safe characters and never repeat', () => {
  const a = generateCredentials();
  const b = generateCredentials();
  for (const value of [a.username, a.password, b.username, b.password]) {
    assert.equal(value.length, 16);
    assert.match(value, /^[A-Za-z0-9]{16}$/);
    assert.equal(encodeURIComponent(value), value, 'must need no percent-encoding');
  }
  assert.notEqual(a.username, b.username);
  assert.notEqual(a.password, a.username);
});

test('a served path answers with its status, an unserved one does not', async () => {
  const { port, server } = await fakeRtsp((path) => (path === '/live0' ? '200 OK' : '404 Not Found'));
  try {
    assert.equal(await describeStatus('127.0.0.1', '/live0', { port }), 200);
    assert.equal(await describeStatus('127.0.0.1', '/nope', { port }), 404);
  } finally {
    server.close();
  }
});

test('a listener that never answers times out rather than hanging', async () => {
  const { port, server } = await fakeRtsp(() => undefined);
  try {
    assert.equal(await describeStatus('127.0.0.1', '/live0', { port, timeoutMs: 300 }), undefined);
  } finally {
    server.close();
  }
});

test('nothing listening is undefined, not a throw', async () => {
  // Port 1 is privileged and unbound in every environment this runs in.
  assert.equal(await describeStatus('127.0.0.1', '/live0', { port: 1, timeoutMs: 500 }), undefined);
});

test('a challenge means served — it is the protected case, not the missing one', () => {
  assert.equal(isServed(200), true);
  assert.equal(isServed(401), true);
  assert.equal(isServed(404), false);
  assert.equal(isServed(undefined), false);
});

test('discovery returns the path the device actually serves', async () => {
  const asked: string[] = [];
  const probe = async (_host: string, path: string) => {
    asked.push(path);
    return path === '/live' ? 200 : 404;
  };
  assert.equal((await discoverPath('10.0.0.5', { probe })).path, '/live');
  // Stopped at the hit rather than probing the rest.
  assert.deepEqual(asked, ['/live0', '/live']);
});

test('discovery gives up rather than guessing when nothing is served', async () => {
  const probe = async () => 404;
  assert.equal((await discoverPath('10.0.0.5', { probe })).path, undefined);
});

test('a failure says whether anything was listening, since the fixes differ', async () => {
  // Nothing answered: no server on 554, so widening the path list cannot help.
  const silent = await discoverPath('10.0.0.5', { probe: async () => undefined });
  assert.match(whyNoPath(silent.tried), /nothing answered RTSP at port 554/);
  // With the probed host known, the line names it — which box was silent matters as much as that one was.
  assert.match(whyNoPath(silent.tried, '10.0.0.5'), /nothing answered RTSP at 10\.0\.0\.5:554/);
  assert.match(whyNoPath(silent.tried), /\/live0/);

  // Answered, but not on a path this app knows — that IS a list this app can fix.
  const wrongPath = await discoverPath('10.0.0.5', { probe: async () => 404 });
  assert.match(whyNoPath(wrongPath.tried), /answered, but serves none of the paths/);
  assert.match(whyNoPath(wrongPath.tried), /\/live0 → 404/);
});

test('every candidate is a path, so a URL built from one is well formed', () => {
  for (const path of CANDIDATE_PATHS) assert.match(path, /^\/[\w./-]+$/);
});

test('the URL carries the credentials, and a log line does not', () => {
  const url = rtspUrl('10.0.0.5', '/live0', { username: 'user', password: 'pass' });
  assert.equal(url, 'rtsp://user:pass@10.0.0.5:554/live0');
  assert.equal(redactUrl(url), 'rtsp://***@10.0.0.5:554/live0');
  // No credentials, no `@` — an anonymous endpoint is still a valid URL.
  assert.equal(rtspUrl('10.0.0.5', '/live0'), 'rtsp://10.0.0.5:554/live0');
  assert.equal(redactUrl('rtsp://10.0.0.5:554/live0'), 'rtsp://10.0.0.5:554/live0');
});
