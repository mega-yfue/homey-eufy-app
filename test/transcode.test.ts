import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { AccessUnitSplitter, openTranscode } from '../lib/transcode.js';

const unit = (...body: number[]): Buffer => Buffer.from([0, 0, 0, 1, 9, 0xf0, ...body]);

test('pictures are cut at their delimiters, wherever the chunks fall', () => {
  const units = [unit(1, 2), unit(3), unit(4, 5, 6)];
  const bytes = Buffer.concat([...units, unit()]);
  for (let size = 1; size <= bytes.length; size++) {
    const got: Buffer[] = [];
    const splitter = new AccessUnitSplitter((u) => got.push(Buffer.from(u)));
    for (let i = 0; i < bytes.length; i += size) splitter.push(bytes.subarray(i, i + size));
    expect(got).toEqual(units);
  }
});

function fakeFfmpeg(script: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'transcode-')), 'ffmpeg');
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

test('a child that ends after pictures is started again, until the source is stopped', async () => {
  const log = vi.fn();
  const video = vi.fn();
  const source = openTranscode(fakeFfmpeg(String.raw`printf '\000\000\000\001\011a\000\000\000\001\011b'`), 'rtsp://127.0.0.1/x', log);
  source.on('video', video);
  await vi.waitFor(() => expect(video.mock.calls.length).toBeGreaterThan(1));
  expect(video.mock.calls[0]![0]).toMatchObject({ codec: 'h264' });
  source.stop();
  const seen = video.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(video.mock.calls.length).toBe(seen);
});

test('a child that delivers nothing ends the source', async () => {
  const log = vi.fn();
  const stop = vi.fn();
  openTranscode(fakeFfmpeg('echo refused >&2; exit 1'), 'rtsp://127.0.0.1/x', log).on('stop', stop);
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  expect(log).toHaveBeenCalledWith('[transcode] ffmpeg ended (1) after 0 picture(s): refused');
});
