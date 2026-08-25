import type { Device as EufyDevice, DeviceManifest } from '@mega-yfue/eufy-sdk';
import { EufyDriverBase } from '../../lib/driver-base.js';
import { tileFor } from '../../lib/routing.js';

export default class extends EufyDriverBase {
  override accepts(manifest: DeviceManifest, dev: EufyDevice): boolean {
    return tileFor(manifest, dev) === 'doorbell';
  }
}
