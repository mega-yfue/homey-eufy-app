import { EufyDriverBase } from '../../lib/driver-base.js';
import { tileFor } from '../../lib/routing.js';

export default class extends EufyDriverBase {
  accepts(manifest, dev) {
    return tileFor(manifest, dev) === 'doorbell';
  }
}
