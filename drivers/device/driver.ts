import type { Device as EufyDevice, DeviceManifest } from '@mega-yfue/eufy-sdk';
import type Homey from 'homey';
import { EufyCameraDevice } from '../../lib/camera-device.js';
import { EufyDeviceBase } from '../../lib/device-base.js';
import { EufyDriverBase } from '../../lib/driver-base.js';
import { glyphVariant } from '../../lib/device-icon.js';
import { stageTileGlyph } from '../../lib/model-icon.js';
import { HOMEY_CLASS, tileFor, type Tile } from '../../lib/routing.js';

/**
 * The catch-all: one pass through the account that offers every eufy device at once.
 *
 * Homey's "Add device" screen lists DRIVERS, and a pair session can only add devices to the driver
 * that started it, so the nine category tiles mean nine sign-ins and nine device lists to add a
 * household. This driver is the one trip. It accepts exactly what the nine accept between them —
 * `tileFor()` is the same table either way, so nothing lands here that would be turned away there,
 * and a device the table claims nowhere is still not offered.
 *
 * What the nine get from their manifest, this driver gives each device at runtime:
 *
 *   - its **Homey class**, via {@link homeyClassFor} and `setClass()` (a lock becomes a `lock`);
 *   - its **device class**, via {@link onMapDeviceClass} (a camera gets the media machinery);
 *   - its **capabilities**, from its own category — which is how the rest of the app already works.
 *
 * The one thing that cannot be per-device is the **Flow surface**: Homey declares a driver's cards at
 * build time, so this driver's are the union of all nine tiles' (`TILE_CAPABILITIES`). A card offered
 * for a device that does not have the capability behind it fails the device's own check when it runs,
 * rather than doing something unintended. A category tile is the narrower surface and stays the
 * better choice for a household of one kind of device; this is the faster one for a mixed household.
 */
export default class extends EufyDriverBase {
  override accepts(manifest: DeviceManifest, dev: EufyDevice): boolean {
    return tileFor(manifest, dev) !== null;
  }

  /**
   * A device paired here keeps its own category, asked fresh of the routing table on every pass.
   *
   * `null` reaches here only when the table claims nothing AND the store holds no tile either — a
   * device the SDK cannot classify right now and could not at pair time. `camera` is the last resort
   * for the same reason the SDK's own classifier defaults to it: it is the most common eufy device
   * and a safe read-only default.
   */
  override categoryOf(tile: Tile | null): Tile {
    return tile ?? 'camera';
  }

  /** Every category's Homey class, since this driver's manifest cannot name one. */
  override homeyClassFor(tile: Tile): string {
    return HOMEY_CLASS[tile];
  }

  /**
   * The category's glyph, staged through `/userdata` because it lives in another driver's assets.
   *
   * Homey resolves a pairing entry's `icon` against the driver's OWN `assets/`, and this driver ships
   * no copy of the nine tiles' twenty glyphs — staging one is cheaper than a tenth copy plus the
   * generator and CI check that would have to keep it honest. `null` when the copy fails, which
   * leaves Homey drawing this driver's own icon.
   */
  protected override glyphFor(tile: Tile, dev: EufyDevice): string | null {
    return stageTileGlyph(tile, glyphVariant(tile, dev));
  }

  /**
   * Which device class Homey instantiates for a paired unit.
   *
   * Cameras and doorbells need `EufyCameraDevice`'s images and live video; nothing else does, and
   * giving a lock a camera's `connect()` costs three log lines a pass about video it was never going
   * to register. Homey calls this synchronously on a throwaway instance, so the answer comes from the
   * store the pairing entry wrote rather than from the SDK.
   *
   * Deliberately a DOWNGRADE from the camera class rather than an upgrade to it: a host that ignored
   * this hook would leave every device on `EufyCameraDevice`, whose media paths are each guarded by
   * the device's own evidence (`camera()`, `rtsp()`) and so do nothing on a lock. The opposite
   * default would silently cost cameras their media.
   */
  onMapDeviceClass(device: Homey.Device): typeof EufyDeviceBase {
    const tile = (device.getStore() as { tile?: Tile } | undefined)?.tile;
    return tile === 'camera' || tile === 'doorbell' ? EufyCameraDevice : EufyDeviceBase;
  }
}
