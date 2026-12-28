import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createServer, connect, type AddressInfo, type Socket } from 'node:net';
import { createHash } from 'node:crypto';
import { RtspRelay, sdpTracks } from '../lib/rtsp-relay.js';

/** A stand-in station on loopback that echoes what it receives, prefixed. */
async function echoStation(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createServer((s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('data', (d) => s.write(`station:${d.toString()}`));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

test('the relay keeps the credentials and path, swaps in its own loopback address, and pipes bytes both ways', async () => {
  const station = await echoStation();
  const relay = new RtspRelay();
  const served = new URL(await relay.serve(`rtsp://user:pass@127.0.0.1:${station.port}/live0`));
  assert.equal(served.hostname, '127.0.0.1');
  assert.notEqual(Number(served.port), station.port);
  assert.equal(served.username, 'user');
  assert.equal(served.pathname, '/live0');

  const viewer = connect(Number(served.port), '127.0.0.1');
  const reply = new Promise<string>((r) => viewer.once('data', (d) => r(d.toString())));
  viewer.write(`OPTIONS rtsp://127.0.0.1/live0 RTSP/1.0\r\nCSeq: 1\r\nAuthorization: Basic ${Buffer.from('user:pass').toString('base64')}\r\n\r\n`);
  assert.equal(await reply, 'station:OPTIONS rtsp://127.0.0.1/live0 RTSP/1.0\r\nCSeq: 1\r\n\r\n');
  viewer.destroy();
  await relay.close();
  await station.close();
});

test('a SETUP over UDP is refused with 461 and never reaches the station; the same over TCP does', async () => {
  const station = await echoStation();
  const relay = new RtspRelay();
  const served = new URL(await relay.serve(`rtsp://user:pass@127.0.0.1:${station.port}/live0`));
  const viewer = connect(Number(served.port), '127.0.0.1');
  const ask = (transport: string): Promise<string> => {
    const reply = new Promise<string>((r) => viewer.once('data', (d) => r(d.toString())));
    viewer.write(
      `SETUP rtsp://x/live0 RTSP/1.0\r\nCSeq: 3\r\nAuthorization: Basic ${Buffer.from('user:pass').toString('base64')}\r\nTransport: ${transport}\r\n\r\n`,
    );
    return reply;
  };
  assert.equal(await ask('RTP/AVP;unicast;client_port=5000-5001'), 'RTSP/1.0 461 Unsupported Transport\r\nCSeq: 3\r\n\r\n');
  assert.match(await ask('RTP/AVP/TCP;unicast;interleaved=0-1'), /^station:SETUP /);
  viewer.destroy();
  await relay.close();
  await station.close();
});

test('a viewer counts as watching for exactly as long as its connection is open', async () => {
  const station = await echoStation();
  const counts: number[] = [];
  const relay = new RtspRelay({ onViewers: (n) => counts.push(n) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`));
  assert.equal(relay.watching, false);

  const viewer = connect(Number(served.port), '127.0.0.1');
  await settle();
  assert.equal(relay.watching, true);

  viewer.destroy();
  await settle();
  assert.equal(relay.watching, false);
  assert.deepEqual(counts, [1, 0]);
  await relay.close();
  await station.close();
});

test('a station that drops the connection ends the viewer too, so it is not counted as watching', async () => {
  const station = await echoStation();
  const relay = new RtspRelay();
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`));
  const viewer = connect(Number(served.port), '127.0.0.1');
  const ended = new Promise<void>((r) => viewer.on('close', () => r()));
  await settle();
  await station.close();
  await ended;
  assert.equal(relay.watching, false);
  await relay.close();
});

test('a leaving viewer is logged with the side that ended it, both opening lines, and the bytes each way', async () => {
  const station = await echoStation();
  const lines: string[] = [];
  const relay = new RtspRelay({ log: (...args) => lines.push(args.join(' ')) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`));
  const viewer = connect(Number(served.port), '127.0.0.1');
  const reply = new Promise<void>((r) => viewer.once('data', () => r()));
  viewer.write('DESCRIBE rtsp://user:pass@127.0.0.1/live0 RTSP/1.0\r\nRequire: www.onvif.org/ver20/backchannel\r\n\r\n');
  await reply;
  viewer.end();
  await settle();
  const left = lines.find((l) => l.includes('viewer left'));
  assert.ok(left, 'a leave record');
  assert.match(left, /viewer left \(0 open\): viewer closed;/);
  assert.match(left, /asked "DESCRIBE rtsp:\/\/\*\*\*@127\.0\.0\.1\/live0 RTSP\/1\.0 \| Require: www\.onvif\.org\/ver20\/backchannel"/);
  assert.match(left, /answered "station:DESCRIBE rtsp:\/\/\*\*\*@127\.0\.0\.1\/live0 RTSP\/1\.0 \| Require: /);
  assert.doesNotMatch(left, /pass/);
  assert.match(left, /\d+ B up, \d+ B down in \d+ ms/);
  await relay.close();
  await station.close();
});

test('an SDP is read as one entry per media section, its first payload named by its rtpmap', () => {
  const sdp = [
    'v=0',
    'm=video 0 RTP/AVP 96',
    'a=rtpmap:96 H264/90000',
    'm=audio 0 RTP/AVP 97 98',
    'a=rtpmap:98 PCMA/8000',
    'a=rtpmap:97 MPEG4-GENERIC/16000/1',
    '',
  ].join('\r\n');
  assert.equal(sdpTracks(sdp), 'video H264/90000, audio MPEG4-GENERIC/16000/1');
  assert.equal(sdpTracks('m=video 0 RTP/AVP 96\r\na=rtpmap:96 H265/90000\r\n'), 'video H265/90000, no audio');
  assert.equal(sdpTracks('m=audio 0 RTP/AVP 8\r\n'), 'audio payload 8');
  assert.equal(
    sdpTracks('m=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\na=fmtp:96 packetization-mode=1;profile-level-id=640032\r\n'),
    'video H264/90000 [packetization-mode=1;profile-level-id=640032], no audio',
  );
});

test('the tracks the station answers a DESCRIBE with are logged once, and the bytes are forwarded unchanged', async () => {
  const sdp = 'v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\nm=audio 0 RTP/AVP 97\r\na=rtpmap:97 MPEG4-GENERIC/16000/1\r\n';
  const answer = `RTSP/1.0 200 OK\r\nCSeq: 2\r\nContent-Type: application/sdp\r\nContent-Length: ${sdp.length}\r\n\r\n${sdp}`;
  const server = createServer((s) => {
    s.on('error', () => undefined);
    s.on('data', () => {
      s.write(answer.slice(0, 40));
      setTimeout(() => s.write(answer.slice(40) + answer), 10);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const lines: string[] = [];
  const relay = new RtspRelay({ log: (...args) => lines.push(args.join(' ')) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${(server.address() as AddressInfo).port}/live0`));
  const viewer = connect(Number(served.port), '127.0.0.1');
  let received = '';
  viewer.on('data', (d) => (received += d.toString('latin1')));
  viewer.write('DESCRIBE rtsp://127.0.0.1/live0 RTSP/1.0\r\nCSeq: 2\r\n\r\n');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(received, answer + answer);
  assert.deepEqual(
    lines.filter((l) => l.includes('offers')),
    ['[relay] the station offers video H264/90000, audio MPEG4-GENERIC/16000/1'],
  );
  viewer.destroy();
  await relay.close();
  await new Promise<void>((r) => server.close(() => r()));
});

test('the leave record is followed by what the media consisted of, counted across chunk boundaries', async () => {
  const sdp = 'v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n';
  const answer = Buffer.from(`RTSP/1.0 200 OK\r\nCSeq: 2\r\nContent-Type: application/sdp\r\nContent-Length: ${sdp.length}\r\n\r\n${sdp}`);
  const packet = (payload: number[]): Buffer =>
    Buffer.from([0x24, 0, 0, 12 + payload.length, 0x80, 96, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, ...payload]);
  const media = Buffer.concat([packet([0x67, 0x64, 0x00]), packet([0x68, 0xee, 0x00]), packet([0x65, 0x88, 0x00]), packet([0x41, 0x9a, 0x00])]);
  const server = createServer((s) => {
    s.on('error', () => undefined);
    s.on('data', () => {
      s.write(Buffer.concat([answer, media.subarray(0, 30)]));
      setTimeout(() => s.write(media.subarray(30)), 10);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const lines: string[] = [];
  const relay = new RtspRelay({ log: (...args) => lines.push(args.join(' ')) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${(server.address() as AddressInfo).port}/live0`));
  const viewer = connect(Number(served.port), '127.0.0.1');
  const received: Buffer[] = [];
  viewer.on('data', (d) => received.push(d));
  viewer.write('DESCRIBE rtsp://127.0.0.1/live0 RTSP/1.0\r\nCSeq: 2\r\n\r\n');
  await new Promise((r) => setTimeout(r, 60));
  // Another view asking while the connection is open: it gets the tally so far.
  await relay.serve(`rtsp://127.0.0.1:${(server.address() as AddressInfo).port}/live0`);
  assert.match(lines.at(-1) ?? '', /the open connection has carried, in \d+ ms, channel 0 video H264\/90000: 4 packets, .* 1 keyframe\(s\)/);
  viewer.destroy();
  await settle();
  assert.deepEqual(Buffer.concat(received), Buffer.concat([answer, media]));
  const carried = lines.find((l) => l.includes('that connection carried'));
  assert.match(
    carried ?? '',
    /^\[relay\] that connection carried channel 0 video H264\/90000: 4 packets, 60 B, first payload opens 6764, 1 SPS, 1 PPS, 1 keyframe\(s\), the first after \d+ ms, 1 other picture\(s\), .*, SPS in the stream \S+ from \d+ ms$/,
  );
  await relay.close();
  await new Promise<void>((r) => server.close(() => r()));
});

test('a station that resets the connection is named as the side that ended it', async () => {
  const resets = createServer((s) => s.once('data', () => s.resetAndDestroy()));
  await new Promise<void>((r) => resets.listen(0, '127.0.0.1', () => r()));
  const lines: string[] = [];
  const relay = new RtspRelay({ log: (...args) => lines.push(args.join(' ')) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${(resets.address() as AddressInfo).port}/live0`));
  const viewer = connect(Number(served.port), '127.0.0.1');
  viewer.on('error', () => undefined);
  const ended = new Promise<void>((r) => viewer.on('close', () => r()));
  viewer.write('OPTIONS rtsp://127.0.0.1/live0 RTSP/1.0\r\n\r\n');
  await ended;
  await settle();
  const left = lines.find((l) => l.includes('viewer left'));
  assert.ok(left, 'a leave record');
  assert.match(left, /: station read ECONNRESET; asked "OPTIONS rtsp:\/\/127\.0\.0\.1\/live0 RTSP\/1\.0", answered nothing; \d+ B up, 0 B down/);
  await relay.close();
  await new Promise<void>((r) => resets.close(() => r()));
});

/** A stand-in station that answers each connection with `respond`, then resets it. */
async function resettingStation(respond: (s: Socket) => void) {
  const server = createServer((s) => {
    s.on('error', () => undefined);
    s.once('data', () => {
      respond(s);
      setTimeout(() => s.resetAndDestroy(), 20);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** Connect a viewer, send one request, and resolve once the relay has ended its connection. */
async function oneRequest(port: number): Promise<void> {
  const viewer = connect(port, '127.0.0.1');
  viewer.on('error', () => undefined);
  viewer.resume();
  const ended = new Promise<void>((r) => viewer.on('close', () => r()));
  viewer.write('DESCRIBE rtsp://127.0.0.1/live0 RTSP/1.0\r\n\r\n');
  await ended;
  await settle();
}

test('a station answering 404 is reported as not serving the stream', async () => {
  const station = await resettingStation((s) => s.write('RTSP/1.0 404 Stream Not Found\r\n\r\n'));
  const ends: string[] = [];
  const relay = new RtspRelay({ onStationEnded: (why) => ends.push(why) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`));
  await oneRequest(Number(served.port));
  assert.deepEqual(ends, ['not-serving']);
  await relay.close();
  await station.close();
});

test('a station resetting a stream it was serving is reported as having ended it', async () => {
  const station = await resettingStation((s) => {
    s.write('RTSP/1.0 200 OK\r\n\r\n');
    s.write(Buffer.alloc(128 * 1024));
  });
  const ends: string[] = [];
  const relay = new RtspRelay({ onStationEnded: (why) => ends.push(why) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`));
  await oneRequest(Number(served.port));
  assert.deepEqual(ends, ['stream-ended']);
  await relay.close();
  await station.close();
});

test('a viewer leaving, or a station resetting before any media, reports nothing', async () => {
  const ends: string[] = [];
  const echo = await echoStation();
  const relay = new RtspRelay({ onStationEnded: (why) => ends.push(why) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${echo.port}/live0`));
  const viewer = connect(Number(served.port), '127.0.0.1');
  const reply = new Promise<void>((r) => viewer.once('data', () => r()));
  viewer.write('OPTIONS\r\n\r\n');
  await reply;
  viewer.destroy();
  await settle();
  await relay.close();
  await echo.close();

  const unauthorized = await resettingStation((s) => s.write('RTSP/1.0 401 Unauthorized\r\n\r\n'));
  const second = new URL(await relay.serve(`rtsp://127.0.0.1:${unauthorized.port}/live0`));
  await oneRequest(Number(second.port));
  assert.deepEqual(ends, []);
  await relay.close();
  await unauthorized.close();
});

/**
 * A stand-in station that requires Digest with one password at a time, answers every authorised
 * request `200`, and follows the answer to `PLAY` with one interleaved media frame.
 */
async function digestStation(frame: Buffer) {
  const md5 = (v: string) => createHash('md5').update(v).digest('hex');
  const state = { password: 'first', unauthorised: 0 };
  const server = createServer((s) => {
    s.on('error', () => undefined);
    let text = '';
    s.on('data', (d) => {
      text += d.toString('latin1');
      let end: number;
      while ((end = text.indexOf('\r\n\r\n')) >= 0) {
        const head = text.slice(0, end);
        text = text.slice(end + 4);
        const [method, uri] = head.split(' ');
        const cseq = /^CSeq: (\S+)/im.exec(head)?.[1] ?? '0';
        const auth = /^Authorization: (.*)$/im.exec(head)?.[1] ?? '';
        const field = (n: string) => new RegExp(`${n}="([^"]*)"`).exec(auth)?.[1];
        const expected = md5(`${md5(`user:eufy:${state.password}`)}:n1:${md5(`${method}:${field('uri') ?? ''}`)}`);
        if (field('uri') !== uri || field('response') !== expected) {
          state.unauthorised += 1;
          s.write(`RTSP/1.0 401 Unauthorized\r\nCSeq: ${cseq}\r\nWWW-Authenticate: Digest realm="eufy", nonce="n1"\r\n\r\n`);
          continue;
        }
        s.write(`RTSP/1.0 200 OK\r\nCSeq: ${cseq}\r\n\r\n`);
        if (method === 'PLAY') s.write(Buffer.concat([Buffer.from([0x24, 0, frame.length >> 8, frame.length & 0xff]), frame]));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as AddressInfo).port,
    state,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** A viewer that sends requests one at a time and collects everything the relay sends back. */
function rtspViewer(port: number) {
  const viewer = connect(port, '127.0.0.1');
  viewer.on('error', () => undefined);
  let received = Buffer.alloc(0);
  viewer.on('data', (d: Buffer) => (received = Buffer.concat([received, d])));
  const until = async (done: (b: Buffer) => boolean) => {
    for (let i = 0; i < 100 && !done(received); i++) await new Promise((r) => setTimeout(r, 10));
    return received;
  };
  return { viewer, received: () => received, until };
}

/** The pair of the address the relay handed out, as a viewer that was given that address presents it. */
const HELD = `Authorization: Basic ${Buffer.from('user:first').toString('base64')}\r\n`;

test('a caller without the pair of a served address is refused by the relay, and the station never hears of it', async () => {
  const station = await digestStation(Buffer.from('x'));
  const relay = new RtspRelay();
  const served = new URL(await relay.serve(`rtsp://user:first@127.0.0.1:${station.port}/live0`));
  const { viewer, until } = rtspViewer(Number(served.port));

  viewer.write(`DESCRIBE rtsp://127.0.0.1:${served.port}/live0 RTSP/1.0\r\nCSeq: 1\r\n\r\n`);
  viewer.write(`DESCRIBE rtsp://127.0.0.1:${served.port}/live0 RTSP/1.0\r\nCSeq: 2\r\nAuthorization: Basic ${Buffer.from('user:guess').toString('base64')}\r\n\r\n`);
  const got = (await until((b) => b.includes('CSeq: 2'))).toString('latin1');
  assert.equal(got.match(/^RTSP\/1\.0 401 Unauthorized\r\nCSeq: \d\r\nWWW-Authenticate: Basic /gm)?.length, 2);
  assert.equal(station.state.unauthorised, 0, 'the relay signed for a caller it had no reason to trust');

  viewer.destroy();
  await relay.close();
  await station.close();
});

test('the relay answers the station\'s challenge itself, so a viewer never sees the station\'s 401, and media passes untouched', async () => {
  const frame = Buffer.from(Array.from({ length: 300 }, (_, i) => i & 0xff));
  const station = await digestStation(frame);
  const relay = new RtspRelay();
  const served = new URL(await relay.serve(`rtsp://user:first@127.0.0.1:${station.port}/live0`));
  const { viewer, until } = rtspViewer(Number(served.port));

  viewer.write(`DESCRIBE rtsp://127.0.0.1:${served.port}/live0 RTSP/1.0\r\nCSeq: 1\r\n${HELD}\r\n`);
  let got = await until((b) => b.includes('CSeq: 1'));
  assert.match(got.toString('latin1'), /^RTSP\/1\.0 200 OK\r\nCSeq: 1\r\n\r\n$/);

  viewer.write(`PLAY rtsp://127.0.0.1:${served.port}/live0 RTSP/1.0\r\nCSeq: 2\r\n${HELD}\r\n`);
  got = await until((b) => b.length >= 38 + 23 + 4 + frame.length);
  const media = got.subarray(got.indexOf(0x24));
  assert.deepEqual(media.subarray(4), frame, 'the interleaved frame was altered');
  assert.equal(station.state.unauthorised, 1, 'only the first request is challenged');

  viewer.destroy();
  await relay.close();
  await station.close();
});

test('a connection that presented the pair once is not asked for it again by a keepalive without it', async () => {
  const station = await digestStation(Buffer.from('x'));
  const relay = new RtspRelay();
  const served = new URL(await relay.serve(`rtsp://user:first@127.0.0.1:${station.port}/live0`));
  const { viewer, until } = rtspViewer(Number(served.port));

  viewer.write(`DESCRIBE rtsp://127.0.0.1:${served.port}/live0 RTSP/1.0\r\nCSeq: 1\r\n${HELD}\r\n`);
  await until((b) => b.includes('CSeq: 1'));
  viewer.write(`GET_PARAMETER rtsp://127.0.0.1:${served.port}/live0 RTSP/1.0\r\nCSeq: 2\r\n\r\n`);
  const got = (await until((b) => b.includes('CSeq: 2'))).toString('latin1');
  assert.match(got, /RTSP\/1\.0 200 OK\r\nCSeq: 2\r\n/);

  viewer.destroy();
  await relay.close();
  await station.close();
});

test('after the station is published again with new credentials, a viewer holding the old ones still gets in', async () => {
  const station = await digestStation(Buffer.from('x'));
  const relay = new RtspRelay();
  const old = new URL(await relay.serve(`rtsp://user:first@127.0.0.1:${station.port}/live0`));

  station.state.password = 'second';
  const renewed = new URL(await relay.serve(`rtsp://user:second@127.0.0.1:${station.port}/live0`));
  assert.equal(renewed.port, old.port, 'the address a viewer holds changed');

  const { viewer, until } = rtspViewer(Number(old.port));
  viewer.write(`DESCRIBE rtsp://127.0.0.1:${old.port}/live0 RTSP/1.0\r\nCSeq: 7\r\n${HELD}\r\n`);
  const got = await until((b) => b.includes('CSeq: 7'));
  assert.match(got.toString('latin1'), /^RTSP\/1\.0 200 OK/);

  viewer.destroy();
  await relay.close();
  await station.close();
});

test('holding drops the open viewers, keeps new ones unread, and connects them to the station served next', async () => {
  const ended = await echoStation();
  const ends: string[] = [];
  const relay = new RtspRelay({ onStationEnded: (why) => ends.push(why) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${ended.port}/live0`));
  const first = connect(Number(served.port), '127.0.0.1');
  first.resume();
  const dropped = new Promise<void>((r) => first.on('close', () => r()));
  await settle();

  relay.hold();
  await dropped;
  await settle();
  assert.equal(relay.watching, false, 'the connection to the ended stream was kept');

  const waiting = connect(Number(served.port), '127.0.0.1');
  let answered = '';
  waiting.on('data', (d) => (answered += d.toString()));
  waiting.write('OPTIONS\r\n\r\n');
  await settle();
  assert.equal(relay.watching, true, 'a held viewer is not counted as watching');
  assert.equal(answered, '', 'a held viewer reached a station before it was served again');

  const renewed = await echoStation();
  const again = new URL(await relay.serve(`rtsp://127.0.0.1:${renewed.port}/live0`));
  assert.equal(again.port, served.port, 'the address a viewer holds changed');
  await settle();
  assert.equal(answered, 'station:OPTIONS\r\n\r\n', 'the held request was not delivered to the new station');
  assert.deepEqual(ends, []);

  waiting.destroy();
  await relay.close();
  await ended.close();
  await renewed.close();
});

test('a held viewer that leaves before the station is served again is forgotten', async () => {
  const station = await echoStation();
  const relay = new RtspRelay();
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`));
  relay.hold();
  const waiting = connect(Number(served.port), '127.0.0.1');
  await settle();
  assert.equal(relay.watching, true);
  waiting.destroy();
  await settle();
  assert.equal(relay.watching, false, 'a held viewer that left is still counted');
  await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`);
  await relay.close();
  await station.close();
});

/** A station that streams `bytes` after the first request, then keeps the connection open and silent. */
async function fallsSilent(bytes: number) {
  const sockets = new Set<Socket>();
  const server = createServer((s) => {
    sockets.add(s);
    s.on('error', () => undefined);
    s.once('data', () => s.write(Buffer.alloc(bytes)));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

test('a station that falls silent on a stream it was serving is reported as stalled, again while it stays silent', async () => {
  const station = await fallsSilent(128 * 1024);
  const ends: string[] = [];
  const lines: string[] = [];
  const relay = new RtspRelay({ stallMs: 150, onStationEnded: (why) => ends.push(why), log: (...a) => lines.push(a.join(" ")) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`));
  const viewer = connect(Number(served.port), '127.0.0.1');
  viewer.resume();
  viewer.write('PLAY');
  await new Promise((r) => setTimeout(r, 600));
  // Repeated, so a restart refused as too soon after the last one is asked for again.
  assert.ok(ends.length >= 2, `reported ${ends.length} time(s)`);
  assert.ok(ends.every((why) => why === 'stream-stalled'));
  assert.equal(lines.filter((l) => l.includes('sent nothing')).length, 1, 'the stall is logged once');
  assert.equal(relay.watching, true, 'a stall closed the connection');
  viewer.destroy();
  await relay.close();
  await station.close();
});

test('silence before any media is not a stall', async () => {
  const station = await fallsSilent(1024);
  const ends: string[] = [];
  const relay = new RtspRelay({ stallMs: 150, onStationEnded: (why) => ends.push(why) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`));
  const viewer = connect(Number(served.port), '127.0.0.1');
  viewer.resume();
  viewer.write('DESCRIBE');
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(ends, []);
  viewer.destroy();
  await relay.close();
  await station.close();
});

test.each(['', 'user:first@'])('a keyframe sent as one SPS unit reaches the viewer as its own units (credentials: "%s")', async (login) => {
  const unit = Buffer.concat([
    Buffer.from([0x3c, 0xc7, 0x64, 0, 0x2a]), // FU-A, start and end, type 7
    Buffer.from([0, 0, 0, 1, 0x28, 0xee]),
    Buffer.from([0, 0, 0, 1, 0x25, 0xab]),
  ]);
  const rtp = Buffer.concat([Buffer.from([0x80, 0xe0, 0, 1, 0, 0, 0, 9, 0, 0, 0, 7]), unit]);
  const sdp = 'v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n';
  const station = createServer((s) => {
    s.on('error', () => undefined);
    s.once('data', () => {
      s.write(`RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Type: application/sdp\r\nContent-Length: ${sdp.length}\r\n\r\n${sdp}`);
      s.write(Buffer.concat([Buffer.from([0x24, 0, 0, rtp.length]), rtp]));
    });
  });
  await new Promise<void>((r) => station.listen(0, '127.0.0.1', () => r()));
  const lines: string[] = [];
  const relay = new RtspRelay({ log: (...a) => lines.push(a.join(' ')) });
  const served = new URL(await relay.serve(`rtsp://${login}127.0.0.1:${(station.address() as AddressInfo).port}/live0`));
  const { viewer, until } = rtspViewer(Number(served.port));
  viewer.write(`DESCRIBE rtsp://127.0.0.1:${served.port}/live0 RTSP/1.0\r\nCSeq: 1\r\n${login ? HELD : ''}\r\n`);

  const got = await until((b) => b.includes(Buffer.from([0x25, 0xab])));
  const media = got.subarray(got.indexOf(sdp) + sdp.length);
  const units: string[] = [];
  for (let at = 0; at < media.length; at += 4 + media.readUInt16BE(at + 2)) units.push(media.subarray(at + 16, at + 4 + media.readUInt16BE(at + 2)).toString('hex'));
  assert.deepEqual(units, ['2764002a', '28ee', '25ab']);
  assert.ok(lines.some((l) => l.includes('repacking them for the player')));

  viewer.destroy();
  await relay.close();
  await new Promise<void>((r) => station.close(() => r()));
});

const SPS_1080P = 'J2QAKq0AzoB4Aifl';
const SPS_4K = 'J2QAM60AzoA8AEPp';

/** What a viewer and the relay's owner got of a station that announces one SPS and then sends `sent`. */
async function pictureSizes(announced: string, sent: string[], hold: boolean) {
  const sdp = `v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\na=fmtp:96 packetization-mode=1;sprop-parameter-sets=${announced},KO48sA==\r\n`;
  const server = createServer((s) => {
    s.on('error', () => undefined);
    s.once('data', () => {
      s.write(`RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Type: application/sdp\r\nContent-Length: ${sdp.length}\r\n\r\n${sdp}`);
      for (const [i, sps] of sent.entries()) {
        const nal = Buffer.from(sps, 'base64');
        const head = Buffer.alloc(16);
        head[0] = 0x24;
        head.writeUInt16BE(12 + nal.length, 2);
        head[4] = 0x80;
        head[5] = 96;
        head.writeUInt16BE(i, 6);
        s.write(Buffer.concat([head, nal]));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const ended: string[] = [];
  const relay: RtspRelay = new RtspRelay({
    onStationEnded: (why) => {
      ended.push(why);
      if (hold) relay.hold();
    },
  });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${(server.address() as AddressInfo).port}/live0`));
  const { viewer, received } = rtspViewer(Number(served.port));
  viewer.write('DESCRIBE rtsp://127.0.0.1/live0 RTSP/1.0\r\nCSeq: 1\r\n\r\n');
  await new Promise((r) => setTimeout(r, 100));
  const got4k = received().includes(Buffer.from(SPS_4K, 'base64'));
  viewer.destroy();
  await relay.close();
  server.close();
  return { ended, got4k };
}

test('a stream announced as 1080p that turns 4K is reported once, and held before the viewer gets that picture', async () => {
  assert.deepEqual(await pictureSizes(SPS_1080P, [SPS_1080P, SPS_4K, SPS_4K], true), { ended: ['picture-grew'], got4k: false });
});

test('a grown picture still reaches the viewer when nobody restarts the stream', async () => {
  assert.deepEqual(await pictureSizes(SPS_1080P, [SPS_4K, SPS_4K], false), { ended: ['picture-grew'], got4k: true });
});

test('a camera that announces 4K, or stays at 1080p, is not reported', async () => {
  assert.deepEqual(await pictureSizes(SPS_4K, [SPS_4K], false), { ended: [], got4k: true });
  assert.deepEqual(await pictureSizes(SPS_1080P, [SPS_1080P], false), { ended: [], got4k: false });
});
