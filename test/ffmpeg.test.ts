import { test } from 'vitest';
import assert from 'node:assert/strict';
import { FfmpegResolver } from '../lib/ffmpeg.js';

/**
 * A resolver whose probe answers from a fixed set — so the preference order is tested without
 * depending on whether the machine running the tests has an ffmpeg.
 */
function resolver(runnable: string[], opts: { override?: string; cloud?: boolean } = {}) {
  const errors: string[] = [];
  const r = new FfmpegResolver({
    log: () => {},
    error: (...args) => void errors.push(args.join(' ')),
    probe: (binary) => runnable.includes(binary),
    ...opts,
  });
  return { r, errors };
}

test('a path the user set wins over PATH', () => {
  const { r } = resolver(['/opt/ffmpeg', 'ffmpeg'], { override: '/opt/ffmpeg' });
  assert.equal(r.cached(), '/opt/ffmpeg');
});

test('a set path that does not run falls through rather than failing, and says why', () => {
  const { r, errors } = resolver(['ffmpeg'], { override: '/opt/broken' });
  assert.equal(r.cached(), 'ffmpeg');
  // The user pointed at it — a silent fall-through would read as the setting being ignored.
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /\/opt\/broken/);
});

test('a system ffmpeg is the self-hosted answer', () => {
  const { r } = resolver(['ffmpeg']);
  assert.equal(r.cached(), 'ffmpeg');
});

test('a host with nothing runnable answers nothing, rather than a path that will fail', () => {
  // The Homey Pro case: the platform will not start ANY child process — measured, not assumed — so
  // there is nothing to find and nothing is bundled or downloaded against that fact any more.
  const { r } = resolver([]);
  assert.equal(r.cached(), undefined);
});

test('Homey Cloud resolves nothing and probes nothing', () => {
  let probed = 0;
  const r = new FfmpegResolver({
    log: () => {},
    error: () => {},
    cloud: true,
    probe: () => {
      probed += 1;
      return true;
    },
  });
  assert.equal(r.cached(), undefined);
  assert.equal(probed, 0, 'the sandbox will not spawn, so nothing should try');
});
