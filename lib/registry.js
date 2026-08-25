/**
 * Serial → Homey device index, and the single subscription that fans SDK events out to them.
 *
 * Every device event goes through one `eufy.on("event", …)` listener. That catch-all fires for every
 * semantic event with the payload tagged by `eventName`, so the app never registers a listener per
 * event name — which also means an event the SDK adds later arrives without an app change, and a
 * re-login cannot leave duplicate listeners behind.
 */

export class Registry {
  /** @param {import('homey').App} app */
  constructor(app) {
    this.app = app;
    /** @type {Map<string, import('homey').Device>} */
    this.devices = new Map();
    this.unsubscribe = undefined;
  }

  /** Index a Homey device by serial. Called from the device's own `onInit`. */
  register(sn, device) {
    this.devices.set(sn, device);
  }

  unregister(sn) {
    this.devices.delete(sn);
  }

  get(sn) {
    return this.devices.get(sn);
  }

  /** Attach to a freshly built client. Safe to call again after a re-login. */
  attach(eufy) {
    this.detach();

    const onEvent = (event) => this.#dispatch('onEufyEvent', event?.deviceSn ?? event?.stationSn, event);
    const onCapabilities = (info) => this.#dispatch('onEufyCapabilities', info?.deviceSn, info);
    const onState = (state) => this.#dispatch('onEufyState', state?.sn, state);
    const onAvailability = (obs) => this.#dispatch('onEufyAvailability', obs?.deviceSn ?? obs?.sn, obs);

    eufy.on('event', onEvent);
    eufy.on('deviceCapabilities', onCapabilities);
    eufy.on('deviceState', onState);
    eufy.on('availability', onAvailability);

    this.unsubscribe = () => {
      eufy.off('event', onEvent);
      eufy.off('deviceCapabilities', onCapabilities);
      eufy.off('deviceState', onState);
      eufy.off('availability', onAvailability);
    };
  }

  detach() {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /**
   * Deliver to the one device that owns the serial.
   *
   * An event for a serial Homey has not paired is normal — the account holds devices the user chose
   * not to add — so it is dropped silently rather than logged, which would otherwise produce a steady
   * stream of noise from every unpaired camera.
   */
  #dispatch(method, sn, payload) {
    if (!sn) return;
    const device = this.devices.get(sn);
    if (!device || typeof device[method] !== 'function') return;
    try {
      const result = device[method](payload);
      // Device handlers are async; an unhandled rejection is fatal on some Homey platforms.
      if (result && typeof result.catch === 'function') result.catch((err) => this.app.error(method, err));
    } catch (err) {
      this.app.error(`[registry] ${method} threw for ${sn}`, err);
    }
  }
}
