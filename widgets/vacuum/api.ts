/**
 * Start, pause and dock a robot vacuum from the dashboard.
 *
 * Reads and writes the standard `vacuumcleaner_state` capability rather than the SDK's clean verbs
 * directly, so the widget, the device tile and any Flow all move the same value — the capability's
 * write IS the verb (see `VACUUM_STATE_COMMANDS` in `lib/capability-map.ts`).
 *
 * The status it reports comes from the generated activity beside that capability, not from the
 * capability itself. Homey's five states cannot say `returning` or `error`, so those are deliberately
 * left unmapped and `vacuumcleaner_state` keeps its previous value while they are true — which on a
 * dashboard reads as a robot that is still cleaning while it drives home. The precise activity is
 * what the robot actually reported, so the widget prefers it and falls back to the standard state on
 * a robot whose activity the SDK did not install.
 */

import type { EufyApp } from '../../app.js';
import { RepeatFilter } from '../../lib/log-repeat.js';

interface Robot {
  getName?(): string;
  hasCapability?(id: string): boolean;
  getCapabilityValue?(id: string): unknown;
  triggerCapabilityListener?(id: string, value: unknown): Promise<unknown>;
  /** The device's own answer to "does a write to this capability reach the robot". */
  canWrite?(id: string): boolean;
  /** Whether the device has described itself to the app yet — see `EufyDeviceBase.described`. */
  described?: boolean;
}

/** Why the buttons are dead, when they are. Three different robots, three different answers. */
type Blocked = 'no-state' | 'not-ready' | 'no-verbs';

interface Handler {
  homey: { app: unknown };
  query?: Record<string, string | undefined>;
  body?: { sn?: string; state?: string };
}

const STATE = 'vacuumcleaner_state';
const ACTIVITY = 'eufy_vacuum_clean_activity';
const BATTERY = 'measure_battery';

/**
 * The three states the widget offers.
 *
 * Homey's other two are not buttons: `charging` is unreachable by design — the SDK folds charging into
 * `docked` — and `spot_cleaning` has no eufy verb behind it, so a button for it would do nothing.
 */
const STATES = ['cleaning', 'stopped', 'docked'];

/**
 * Why a widget is showing nothing, in the app log.
 *
 * A dashboard polls forever, so a widget pointed at a robot that cannot answer would say the same
 * thing four times a minute for as long as it is on screen. Held to one line per five minutes by the
 * same filter the SDK's own repeating channels go through — the first occurrence is what a reader
 * needs, and the count rides out on the next one.
 */
const diagnosis = new RepeatFilter();

function app(homey: Handler['homey']): EufyApp {
  return homey.app as EufyApp;
}

function report(homey: Handler['homey'], message: string): void {
  const line = diagnosis.admit(message);
  if (line) app(homey).log(line);
}

function robot(homey: Handler['homey'], sn: string | undefined): Robot | undefined {
  if (!sn) return undefined;
  return app(homey).registry.get(sn) as Robot | undefined;
}

/**
 * One capability value, or `undefined` where this robot does not have that capability.
 *
 * Every read here is optional on purpose: the capability set is reconciled from what the unit itself
 * reported, so a robot with no battery reading or no decoded activity is a normal robot, not an error.
 */
function read(device: Robot, id: string): unknown {
  if (device.hasCapability && !device.hasCapability(id)) return undefined;
  return device.getCapabilityValue?.(id);
}

/**
 * Why this robot cannot be commanded, or `null` when it can.
 *
 * Two different robots both end up with three grey buttons, and a person cannot tell them apart from
 * the dashboard: one never reported a cleaning state at all, the other reports one but installed none
 * of the clean verbs. The binding's `writable` is what separates them — it is the same fact that
 * decides whether a capability listener was registered, so what the widget greys out is exactly what
 * a press could not have reached. Both answers travel to the page, which says which it is.
 */
function blocked(device: Robot): Blocked | null {
  if (!device.hasCapability?.(STATE)) return 'no-state';
  // The DEVICE decides this, not the widget. Asking its bindings directly is what made a robot whose
  // tile works report itself uncontrollable here: bindings are rebuilt on every reconcile and a thin
  // pass leaves them without the state's entry, while the capability listener that pass never touched
  // is still what the tile presses. `canWrite` is both facts, in the one place that owns them.
  if (!device.canWrite) return null;
  if (device.canWrite(STATE)) return null;
  // A robot that has not described itself since the app started is not a robot without verbs — its
  // capabilities are the ones Homey kept from last time, and its own tile is wired to nothing either.
  // That window closes by itself when the robot next reports, so it is worth saying rather than
  // reporting as a device that cannot do this.
  return device.described === false ? 'not-ready' : 'no-verbs';
}

export default {
  async getState({ homey, query }: Handler): Promise<{
    name: string;
    state: string | null;
    activity: string | null;
    battery: number | null;
    controllable: boolean;
    blocked: Blocked | null;
  } | null> {
    const device = robot(homey, query?.sn);
    if (!device) {
      if (query?.sn) report(homey, `[widget:vacuum] no paired robot for ${query.sn}`);
      return null;
    }

    const state = read(device, STATE);
    const activity = read(device, ACTIVITY);
    const battery = read(device, BATTERY);
    // The two states a person sees as "the widget does nothing", each with the reason it happened.
    const why = blocked(device);
    const name = device.getName?.() ?? '';
    if (why === 'no-state') {
      report(homey, `[widget:vacuum] ${name} has no ${STATE}; it reported no activity`);
    } else if (why === 'not-ready') {
      report(homey, `[widget:vacuum] ${name} has not described itself since the app started; nothing is wired yet`);
    } else if (why === 'no-verbs') {
      report(homey, `[widget:vacuum] ${name} reported no clean commands; readout only`);
    }
    return {
      name: device.getName?.() ?? String(query?.sn),
      state: typeof state === 'string' ? state : null,
      activity: typeof activity === 'string' ? activity : null,
      battery: typeof battery === 'number' ? Math.round(battery) : null,
      controllable: why === null,
      blocked: why,
    };
  },

  async setState({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = robot(homey, body?.sn);
    if (!device) throw new Error('That robot vacuum is not paired any more.');
    if (!body?.state || !STATES.includes(body.state)) throw new Error(`Unknown state: ${String(body?.state)}`);

    // Through the capability listener, not setCapabilityValue: the listener is what actually commands
    // the robot. Setting the value directly would move the tile and leave the robot where it was.
    if (blocked(device) !== null || !device.triggerCapabilityListener) {
      throw new Error('This robot has not reported the clean commands, so Homey can only show its state.');
    }
    // One line per press, unfiltered: a press is a person asking, and "did the app even hear it" is
    // the first question when a button appears to do nothing.
    app(homey).log(`[widget:vacuum] ${device.getName?.() ?? ''} → ${body.state}`);
    await device.triggerCapabilityListener(STATE, body.state);
    return { ok: true };
  },
};
