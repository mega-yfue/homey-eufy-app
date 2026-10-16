/**
 * Start, pause and dock a robot mower from the dashboard.
 *
 * A mower is the SDK's `vacuum_clean` capability on a distinct product family, so the app maps it to
 * the same `vacuumcleaner_state` and the same activity, and this widget is the vacuum widget's handler
 * pointed at a mower — the commands, the reasons a control is dead and the log lines are its.
 */

import vacuum from '../vacuum/api.js';

type Args<K extends keyof typeof vacuum> = Parameters<(typeof vacuum)[K]>[0];

export default {
  async getState(args: Args<'getState'>) {
    return vacuum.getState(args);
  },

  async setState(args: Args<'setState'>) {
    return vacuum.setState(args);
  },

  async getIcon(args: Args<'getIcon'>) {
    return vacuum.getIcon(args);
  },
};
