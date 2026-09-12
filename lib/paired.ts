/**
 * Which eufy serials this app already has a Homey device for.
 *
 * Pairing asks this so it can leave them out of the list, and it is asked of the WHOLE app rather than
 * of one driver. The nine tiles are mutually exclusive, so today they cannot offer the same device
 * twice — but a unit the SDK reclassifies between pairings, a camera that starts reporting
 * `doorbell`, would be offered again under its new tile while its old device still exists. One serial
 * as two Homey devices, with separate Flows and settings and nothing saying they are the same camera,
 * is a state Homey gives no way to repair: `ManagerDrivers` offers `getDriver` and `getDrivers` and
 * nothing that moves or creates a device, so neither the app nor the user can merge them.
 *
 * The serial is the identity. `data.sn` is immutable and is what the SDK is addressed by, so it is the
 * one field that means the same thing in every driver.
 *
 * Pure and structural on purpose: the decision is here and the Homey call is at the edge, so a spec
 * can pass literals rather than a running Homey.
 */

/** What this needs of a Homey device: the `data` it was paired with. */
export interface PairedDevice {
  getData(): unknown;
}

/** What this needs of a Homey driver: its id, for a log line, and its devices. */
export interface DeviceOwner {
  id?: string;
  getDevices(): readonly PairedDevice[];
}

/**
 * Every serial these drivers hold a device for.
 *
 * A driver that has never had a device may not be instantiated and can throw when asked; one that
 * throws contributes nothing and is reported. That direction is deliberate — a serial missed here is
 * a device offered again, which a person can decline, where a serial wrongly included is a device
 * they cannot add at all.
 *
 * @param drivers `homey.drivers.getDrivers()`, or anything shaped like its values
 * @param onError called with the driver that could not be read
 */
export function pairedSerials(
  drivers: Iterable<DeviceOwner>,
  onError?: (driverId: string, err: unknown) => void,
): Set<string> {
  const serials = new Set<string>();
  for (const driver of drivers) {
    try {
      for (const device of driver.getDevices()) {
        const sn = (device.getData() as { sn?: unknown } | null | undefined)?.sn;
        if (typeof sn === 'string' && sn) serials.add(sn);
      }
    } catch (err) {
      onError?.(driver.id ?? '(unnamed driver)', err);
    }
  }
  return serials;
}
