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
