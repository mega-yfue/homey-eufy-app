/**
 * Logging that carries a label someone can read, instead of Homey's prefix chain.
 *
 * `SimpleClass.log` composes the OWNER CHAIN into every line it writes, so a device's lines arrive as
 *
 *     [ManagerDrivers] [Driver:camera] [Device:2f1c8e0a-…-…] adding capability volume_mute
 *
 * which is most of the line and none of the meaning. The uuid matches nothing a person can see; the
 * two managers in front of it are the same on every line every device in the app writes. With six
 * cameras coming up, the part that says what happened starts two thirds of the way across the column.
 *
 * Nothing in the SDK composes that prefix, so it cannot be shortened — but it can be left unused.
 * `Homey.App`'s own logger sits at the top of the chain with nothing in front of it, so a device or a
 * driver that writes THROUGH THE APP gets the same timestamp, the same level and the same
 * destination, carrying only the label it chose for itself: the device's name, the driver's tile.
 *
 * The app is reached as `this.homey.app`, which the Homey types call `unknown` and which is genuinely
 * absent for a moment during startup — hence the duck test and the fallback. A line written the old
 * way is still a line; a logger that throws inside a catch block turns an error being reported into
 * an error being raised.
 */

import { inspect } from 'node:util';

/** Anything that can take a log line — `Homey.App`, `Homey.Device`, or a spec's double. */
export interface Logger {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/** Whether `candidate` can take a log line. `this.homey.app` is `unknown` to the Homey types. */
export function isLogger(candidate: unknown): candidate is Logger {
  if (typeof candidate !== 'object' || candidate === null) return false;
  const { log, error } = candidate as Partial<Logger>;
  return typeof log === 'function' && typeof error === 'function';
}

/**
 * Write one line through `app`, or through `own` when there is no app to write through.
 *
 * @param level which of the two the caller was asked for
 * @param app `this.homey.app`, untyped and possibly not there yet
 * @param own the caller's own logger — `SimpleClass`'s, prefix chain and all
 * @param args the line, already labelled by the caller
 */
export function writeUnprefixed(level: 'log' | 'error', app: unknown, own: Logger, args: unknown[]): void {
  if (isLogger(app)) {
    try {
      app[level](...args);
      return;
    } catch {
      // The app's logger refused. The caller's own is still there, and a prefixed line beats none.
    }
  }
  own[level](...args);
}

/** eufy's account id, as the SDK writes it. A diagnostic report gets pasted in public. */
const ACCOUNT_ID = /\b[0-9a-f]{40}\b/g;

/**
 * One SDK log argument, fit for a report: the account id masked, and a plain record on one line. A report
 * holds only the last hundred-odd lines, and Node prints a record over one line per field.
 */
export function sdkLogArg(arg: unknown): unknown {
  if (typeof arg === 'string') return arg.replace(ACCOUNT_ID, '<account>');
  if (typeof arg !== 'object' || arg === null || arg instanceof Error) return arg;
  return inspect(arg, { breakLength: Infinity, compact: true }).replace(ACCOUNT_ID, '<account>');
}
