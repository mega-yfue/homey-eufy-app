import { EufyCameraDevice } from '../../lib/camera-device.js';

/**
 * The class Homey falls back to when {@link module:drivers/device/driver~onMapDeviceClass} does not
 * decide — the camera one, deliberately.
 *
 * Its media paths are each guarded by the device's own evidence (`camera()`, `rtsp()`), so a lock
 * that ends up here registers no images and no video; it only says so in the log. The opposite
 * default would silently cost every camera paired through the catch-all its images and live stream.
 */
export default class extends EufyCameraDevice {}
