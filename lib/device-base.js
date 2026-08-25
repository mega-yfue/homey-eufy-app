/**
 * The base every eufy Homey device extends.
 *
 * A driver's `device.js` is thin on purpose: the behaviour is the same for a camera, a lock and a
 * mower, because the SDK reports what each one exposes and this class renders that. A driver only
 * overrides where the Homey device CLASS genuinely differs — a doorbell's press, a station's guard
 * mode — never to name a eufy parameter.
 */

import Homey from 'homey';
import { capabilitiesFor } from './capability-map.js';
import { reachability, silenceReason } from './availability.js';

export class EufyDeviceBase extends Homey.Device {
  async onInit() {
    this.sn = this.getData().sn;
    /** id → { capability, property, standard, writable, read, write } */
    this.bindings = new Map();

    this.homey.app.registry.register(this.sn, this);
    await this.connect();
  }

  /**
   * Resolve the SDK device, reconcile capabilities and seed values.
   *
   * Kept separate from `onInit` because it also runs after a re-login, when the SDK object the app
   * held has been replaced.
   */
  async connect() {
    const eufy = this.homey.app.client;
    if (!eufy) {
      await this.setUnavailable(this.homey.__('error.not_signed_in')).catch(this.error);
      return;
    }

    try {
      this.dev = await eufy.getDevice(this.sn);
    } catch (err) {
      this.error('could not resolve device', err);
      await this.setUnavailable(this.homey.__('error.unreachable')).catch(this.error);
      return;
    }

    await this.reconcileCapabilities();
    await this.refresh();
    await this.setAvailable().catch(this.error);
  }

  /**
   * Bring Homey's capability list in line with what this unit actually exposes.
   *
   * Only the difference is applied: `addCapability`/`removeCapability` are expensive and a no-op init
   * is the common case. Capabilities only ever widen in the SDK, so a removal here means the mapping
   * table changed between app versions, not that the device lost a feature — worth a log line.
   */
  async reconcileCapabilities() {
    const manifest = this.dev.describe();
    const { capabilities, bindings, skipped } = capabilitiesFor(manifest);
    this.bindings = bindings;

    if (skipped.length) this.log('unrenderable properties skipped:', skipped.join(', '));

    const current = new Set(this.getCapabilities());
    const wanted = new Set(capabilities);

    for (const id of wanted) {
      if (current.has(id)) continue;
      this.log('adding capability', id);
      await this.addCapability(id).catch((err) => this.error(`addCapability ${id}`, err));
    }
    for (const id of current) {
      if (wanted.has(id)) continue;
      this.log('removing capability', id, '(no longer reported)');
      await this.removeCapability(id).catch((err) => this.error(`removeCapability ${id}`, err));
    }

    this.registerWriteListeners();
  }

  /**
   * Register a listener for every writable capability.
   *
   * `binding.writable` already reflects the SDK's own gating — a write the device gave no evidence
   * for, or one whose wire is unverified, is not installed and never reaches here. That is what keeps
   * a control that silently does nothing off the user's screen.
   */
  registerWriteListeners() {
    for (const [id, binding] of this.bindings) {
      if (!binding.writable || this.writeListeners?.has(id)) continue;
      this.writeListeners ??= new Set();
      this.writeListeners.add(id);
      this.registerCapabilityListener(id, async (value) => {
        const outgoing = binding.write ? binding.write(value) : value;
        this.log(`write ${id} → ${binding.capability}.${binding.property} =`, outgoing);
        await this.homey.app.client.setProperty(this.sn, binding.property, outgoing);
      });
    }
  }

  /** Pull every bound property's current value and push it into Homey. */
  async refresh() {
    if (!this.dev) return;
    const values = this.dev.getProperties();
    for (const [id, binding] of this.bindings) {
      const entry = values[binding.property];
      if (entry === undefined) continue;
      await this.publish(id, binding, entry.value);
    }
    await this.updateAvailability();
  }

  /**
   * Write one value to a Homey capability, applying the binding's read transform.
   *
   * A transform returning `undefined` means "this SDK value has no Homey representation" — the guard
   * mode enum is the live example — and leaves the capability untouched rather than clearing it.
   */
  async publish(id, binding, raw) {
    const value = binding.read ? binding.read(raw) : raw;
    if (value === undefined) return;
    if (this.getCapabilityValue(id) === value) return;
    await this.setCapabilityValue(id, value).catch((err) => this.error(`setCapabilityValue ${id}`, err));
  }

  /** A semantic event arrived for this device. */
  async onEufyEvent(event) {
    await this.driver.onEufyEvent?.(this, event);
    // An event usually means a property moved too; the SDK has already applied it to the device.
    await this.refresh();
  }

  /** The SDK re-resolved this device and it gained capabilities. */
  async onEufyCapabilities(info) {
    this.log('capabilities widened:', info?.gained?.join(', '));
    await this.reconcileCapabilities();
    await this.refresh();
  }

  async onEufyState() {
    await this.updateAvailability();
  }

  async onEufyAvailability() {
    await this.updateAvailability();
  }

  /**
   * Apply this app's silence threshold.
   *
   * The SDK deliberately reports no `online` boolean, because the right threshold differs per device.
   * lib/availability.js owns that opinion; this only applies it.
   */
  async updateAvailability() {
    const eufy = this.homey.app.client;
    if (!eufy || !this.dev) return;

    let lastSeenMs;
    try {
      lastSeenMs = eufy.deviceState(this.sn)?.lastSeenMs;
    } catch {
      return; // no state yet — say nothing rather than guess
    }

    const { reachable, silentMs } = reachability(this.dev.codec, lastSeenMs);
    if (reachable) {
      if (!this.getAvailable()) await this.setAvailable().catch(this.error);
      return;
    }
    if (this.getAvailable()) await this.setUnavailable(silenceReason(silentMs)).catch(this.error);
  }

  async onDeleted() {
    this.homey.app.registry.unregister(this.sn);
  }

  async onUninit() {
    this.homey.app.registry.unregister(this.sn);
  }
}

export default EufyDeviceBase;
