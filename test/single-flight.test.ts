import { test } from 'vitest';
import assert from 'node:assert/strict';
import { SingleFlight } from '../lib/single-flight.js';

/** A task whose completion the spec controls, so callers can be made to arrive mid-run. */
function held() {
  let release!: () => void;
  const runs: Array<Promise<void>> = [];
  const task = (): Promise<void> => {
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runs.push(gate);
    return gate;
  };
  return {
    task,
    get started(): number {
      return runs.length;
    },
    /** Let the run in flight finish. */
    finish(): void {
      release();
    },
  };
}

/** Let every pending microtask and timer callback run. */
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test('callers arriving during a run join it instead of starting another', async () => {
  const gate = held();
  const flight = new SingleFlight(gate.task);

  const first = flight.run();
  const joiners = [flight.run(), flight.run(), flight.run()];
  assert.equal(gate.started, 1, 'three more callers must not start three more runs');
  assert.equal(flight.busy, true);

  gate.finish();
  await tick();
  // The joiners asked while the first pass was already under way, so one more pass follows — once,
  // however many of them there were.
  assert.equal(gate.started, 2);
  gate.finish();
  await Promise.all([first, ...joiners]);
  assert.equal(gate.started, 2, 'the trailing pass is not itself repeated');
  assert.equal(flight.busy, false, 'nothing is left in flight');
});

test('a run nobody joined is not repeated', async () => {
  let runs = 0;
  const flight = new SingleFlight(async () => {
    runs++;
  });
  await flight.run();
  assert.equal(runs, 1);
  await flight.run();
  assert.equal(runs, 2, 'a later call is a new run, not a joined one');
});

test('a joined run finishes for everyone who joined it', async () => {
  const gate = held();
  const flight = new SingleFlight(gate.task);
  let done = 0;
  const all = [flight.run(), flight.run()].map((p) => p.then(() => done++));
  gate.finish();
  await tick();
  gate.finish();
  await Promise.all(all);
  assert.equal(done, 2);
});

test('a failed run reaches every caller and leaves nothing in flight', async () => {
  let attempts = 0;
  const flight = new SingleFlight(async () => {
    attempts++;
    throw new Error('reconcile failed');
  });

  const first = flight.run();
  const joined = flight.run();
  await assert.rejects(first, /reconcile failed/);
  await assert.rejects(joined, /reconcile failed/, 'a joiner sees the failure rather than hanging');
  assert.equal(flight.busy, false);

  // And the failure is not sticky: the next caller gets a fresh attempt.
  await assert.rejects(flight.run(), /reconcile failed/);
  assert.equal(attempts, 2, 'the failed run swallowed its own trailing pass');
});
