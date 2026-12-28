import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:net';
import { describeSdp, describeStatus, redactUrl } from '../lib/rtsp.js';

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

test('a log line does not carry the credentials a URL does', () => {
  assert.equal(redactUrl('rtsp://user:pass@10.0.0.5:554/live0'), 'rtsp://***@10.0.0.5:554/live0');
  // No credentials, no `@` — an anonymous endpoint's URL is left as-is.
  assert.equal(redactUrl('rtsp://10.0.0.5:554/live0'), 'rtsp://10.0.0.5:554/live0');
});

/** A listener that enforces authentication, speaking whichever scheme the test pins. */
async function fakeAuthRtsp(
  challenge: string,
  accepts: (authorization: string, requestUri: string) => boolean,
): Promise<{ port: number; server: Server }> {
  const server = createServer((socket) => {
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk.toString('latin1');
      if (!buffered.includes('\r\n\r\n')) return;
      const uri = /^DESCRIBE (\S+) RTSP/.exec(buffered)?.[1] ?? '';
      const auth = /^Authorization:\s*(.+?)\r?$/im.exec(buffered)?.[1];
      if (auth && accepts(auth, uri)) socket.end('RTSP/1.0 200 OK\r\nCSeq: 1\r\n\r\n');
      else socket.end(`RTSP/1.0 401 Unauthorized\r\nCSeq: 1\r\nWWW-Authenticate: ${challenge}\r\n\r\n`);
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

test('credentials are verified against a Basic challenge: 200 for the right pair, 401 for a stale one', async () => {
  const good = Buffer.from('user:pass').toString('base64');
  const { port, server } = await fakeAuthRtsp('Basic realm="eufy"', (auth) => auth === `Basic ${good}`);
  try {
    assert.equal(await describeStatus('127.0.0.1', '/live0', { port }), 401, 'no credentials stays a plain 401');
    assert.equal(
      await describeStatus('127.0.0.1', '/live0', { port, credentials: { username: 'user', password: 'pass' } }),
      200,
    );
    assert.equal(
      await describeStatus('127.0.0.1', '/live0', { port, credentials: { username: 'user', password: 'stale' } }),
      401,
      'the previous cycle pair must fail, not pass as served',
    );
  } finally {
    server.close();
  }
});

test('credentials are verified against a Digest challenge — eufy\'s own default scheme', async () => {
  const { createHash } = await import('node:crypto');
  const md5 = (v: string) => createHash('md5').update(v).digest('hex');
  const realm = 'EufyRealm';
  const nonce = 'abc123nonce';
  const { port, server } = await fakeAuthRtsp(
    `Digest realm="${realm}", nonce="${nonce}", qop="auth"`,
    (auth, uri) => {
      const field = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(auth)?.[1] ?? new RegExp(`${name}=([^",\\s]+)`).exec(auth)?.[1];
      if (!auth.startsWith('Digest')) return false;
      const ha1 = md5(`user:${realm}:pass`);
      const ha2 = md5(`DESCRIBE:${field('uri')}`);
      const expected = md5(`${ha1}:${nonce}:${field('nc')}:${field('cnonce')}:auth:${ha2}`);
      return field('response') === expected && field('uri') === uri;
    },
  );
  try {
    assert.equal(
      await describeStatus('127.0.0.1', '/live0', { port, credentials: { username: 'user', password: 'pass' } }),
      200,
    );
    assert.equal(
      await describeStatus('127.0.0.1', '/live0', { port, credentials: { username: 'user', password: 'stale' } }),
      401,
    );
  } finally {
    server.close();
  }
});

test('the SDP is read whole with the credentials of the address, also when it follows its headers later', async () => {
  const sdp = 'v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H265/90000\r\n';
  const good = Buffer.from('user:p@ss').toString('base64');
  const server = createServer((socket) => {
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      if (!chunk.toString().includes(`Basic ${good}`)) return void socket.end('RTSP/1.0 401 Unauthorized\r\nWWW-Authenticate: Basic realm="eufy"\r\n\r\n');
      socket.write(`RTSP/1.0 200 OK\r\nContent-Length: ${sdp.length}\r\n\r\n`);
      setTimeout(() => socket.write(sdp), 30);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as { port: number };
  try {
    assert.equal(await describeSdp(`rtsp://user:p%40ss@127.0.0.1:${port}/live0`), sdp);
    assert.equal(await describeSdp(`rtsp://user:stale@127.0.0.1:${port}/live0`), undefined);
  } finally {
    server.close();
  }
});
