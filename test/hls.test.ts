import { test } from 'vitest';
import assert from 'node:assert/strict';
import { HlsWindow } from '../lib/hls.js';

const frag = (n: number) => Buffer.from(`fragment-${n}`);

test('a window is not servable until it has both an init segment and a fragment', () => {
  const w = new HlsWindow();
  assert.equal(w.ready, false);
  w.setInit(Buffer.from('init'));
  assert.equal(w.ready, false, 'an init segment alone is not a stream');
  w.append(frag(1), 2);
  assert.equal(w.ready, true);
});

test('fragments are numbered from zero and retrievable by sequence', () => {
  const w = new HlsWindow();
  assert.equal(w.append(frag(0), 2), 0);
  assert.equal(w.append(frag(1), 2), 1);
  assert.deepEqual(w.get(1)?.data, frag(1));
  assert.equal(w.get(99), undefined);
});

test('the window slides, dropping the oldest fragment', () => {
  const w = new HlsWindow({ capacity: 3 });
  for (let i = 0; i < 5; i++) w.append(frag(i), 2);
  assert.equal(w.size, 3);
  assert.equal(w.get(0), undefined, 'the oldest aged out');
  assert.deepEqual(w.get(4)?.data, frag(4));
});

test('EXT-X-MEDIA-SEQUENCE counts fragments evicted, not appended', () => {
  // The most common HLS bookkeeping bug: get this wrong and a player replays or skips.
  const w = new HlsWindow({ capacity: 3 });
  assert.equal(w.mediaSequence, 0);
  for (let i = 0; i < 3; i++) w.append(frag(i), 2);
  assert.equal(w.mediaSequence, 0, 'nothing evicted yet');
  w.append(frag(3), 2);
  assert.equal(w.mediaSequence, 1);
  w.append(frag(4), 2);
  assert.equal(w.mediaSequence, 2);
});

test('the playlist is self-contained: no EXT-X-MAP, and segments carry their own init', () => {
  const w = new HlsWindow({ capacity: 3 });
  w.setInit(Buffer.from('INIT'));
  w.append(Buffer.from('FRAG0'), 2);
  w.append(Buffer.from('FRAG1'), 2);

  const m3u8 = w.playlist('/live/CAM');
  // No EXT-X-MAP on purpose. Homey's player was observed fetching the playlist and a media segment
  // and never the init — so the init cannot be a separate, load-bearing fetch. And since segments
  // now carry it themselves, pointing at it as well would hand a compliant player two copies.
  assert.doesNotMatch(m3u8, /EXT-X-MAP/);
  assert.match(m3u8, /\/live\/CAM\/0\.m4s/);
  assert.match(m3u8, /\/live\/CAM\/1\.m4s/);

  // Every served segment decodes on its own: init first, then the fragment.
  assert.equal(w.segment(0)!.toString(), 'INITFRAG0');
  assert.equal(w.segment(1)!.toString(), 'INITFRAG1');
  // The raw fragment is still what the window STORES — the join happens at serve time, not in memory.
  assert.equal(w.get(0)!.data.toString(), 'FRAG0');
  assert.equal(w.segment(99), undefined);
});

test('a live playlist never carries EXT-X-ENDLIST', () => {
  // ENDLIST tells the player the stream is over and to stop polling.
  const w = new HlsWindow();
  w.setInit(Buffer.from('init'));
  w.append(frag(0), 2);
  assert.ok(!w.playlist('/live/CAM').includes('ENDLIST'));
});

test('the target duration grows to cover the longest fragment', () => {
  // A fragment longer than the advertised target stalls players.
  const w = new HlsWindow({ targetDuration: 2 });
  w.append(frag(0), 1.5);
  assert.equal(w.targetDuration, 2);
  w.append(frag(1), 4.2);
  assert.equal(w.targetDuration, 5, 'rounded up to cover 4.2s');
  assert.match(w.playlist('/x'), /#EXT-X-TARGETDURATION:5/);
});

test('a nonsense duration falls back to the target rather than poisoning the playlist', () => {
  const w = new HlsWindow({ targetDuration: 2 });
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) w.append(frag(0), bad);
  assert.match(w.playlist('/x'), /#EXTINF:2\.000,/);
  assert.equal(w.targetDuration, 2);
});

test('a new init segment invalidates the fragments that preceded it', () => {
  // Old fragments no longer decode against a new init, so serving them would produce a corrupt
  // stream rather than a brief gap.
  const w = new HlsWindow({ capacity: 5 });
  w.setInit(Buffer.from('init-a'));
  w.append(frag(0), 2);
  w.append(frag(1), 2);
  w.setInit(Buffer.from('init-b'));
  assert.equal(w.size, 0);
  assert.equal(w.mediaSequence, 2, 'the discarded fragments still count as evicted');
  assert.equal(w.ready, false);
});

test('re-setting the same init segment is a no-op', () => {
  const w = new HlsWindow();
  w.setInit(Buffer.from('init'));
  w.append(frag(0), 2);
  w.setInit(Buffer.from('init'));
  assert.equal(w.size, 1, 'an unchanged init must not discard the window');
});

test('sequence numbers keep rising across a reset, so a player never sees one reused', () => {
  const w = new HlsWindow({ capacity: 2 });
  w.setInit(Buffer.from('init'));
  w.append(frag(0), 2);
  w.reset();
  assert.equal(w.ready, false);
  w.setInit(Buffer.from('init'));
  assert.equal(w.append(frag(1), 2), 1, 'numbering continues rather than restarting');
});

test('capacity is never below one, whatever it is configured to', () => {
  const w = new HlsWindow({ capacity: 0 });
  w.append(frag(0), 2);
  assert.equal(w.size, 1);
});

test('a byte budget bounds memory where a fragment count cannot', () => {
  // capacity is about HLS — three fragments is the minimum for a stable live playlist — and says
  // nothing about bytes. A 2K camera's three fragments are a different number entirely from a
  // 1080p camera's, and the memory limit does not care which.
  const w = new HlsWindow({ capacity: 10, maxBytes: 3_000_000 });
  w.setInit(Buffer.from('init'));
  for (let i = 0; i < 6; i++) w.append(Buffer.alloc(1_000_000), 2);

  assert.ok(w.bytes <= 3_000_000, `held ${w.bytes} bytes`);
  assert.equal(w.size, 3, 'evicted on bytes, well before the count limit of 10');
  // Still playable, and the sequence bookkeeping still reflects what was dropped.
  assert.ok(w.ready);
  assert.equal(w.mediaSequence, 3);
});

test('one oversized fragment is kept rather than leaving nothing to play', () => {
  const w = new HlsWindow({ capacity: 4, maxBytes: 1000 });
  w.setInit(Buffer.from('init'));
  w.append(Buffer.alloc(50_000), 2);
  // Over budget, but a window with no fragments cannot be played at all — which is worse.
  assert.equal(w.size, 1);
  assert.ok(w.ready);
});
