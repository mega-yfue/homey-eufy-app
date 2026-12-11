/**
 * Start, pause and dock a robot mower from the dashboard.
 *
 * A mower is the SDK's `vacuum_clean` capability on a distinct product family, so the app maps it to
 * the same `vacuumcleaner_state` and the same activity, and this widget is the vacuum widget's handler
 * pointed at a mower — the commands, the reasons a control is dead and the log lines are its.
 */

export { default } from '../vacuum/api.js';
