import { EufyDeviceBase } from '../../lib/device-base.js';
import { driveProblem, storageFigures } from '../../lib/drive.js';
import { DRIVE_PROBLEM_TITLE } from '../../lib/titles.js';

const PROBLEM = 'alarm_problem';
const STORAGE = { total: 'eufy_storage_storagetotal', used: 'eufy_storage_storageused', free: 'eufy_storage_storagefree' } as const;

/** How often the storage is asked about. It is a P2P read, and a drive fails or fills over days rather than minutes. */
const DRIVE_CHECK_MS = 60 * 60_000;

/** A HomeBase, with its storage and an alarm on its recording drive where it reports them — only a HomeBase 3 does. */
export default class extends EufyDeviceBase {
  protected override readonly ownCapabilities = [PROBLEM, ...Object.values(STORAGE)];
  private driveTimer?: NodeJS.Timeout;
  private driveFailureLogged = false;

  override async connect(): Promise<void> {
    await super.connect();
    this.driveTimer ??= this.homey.setInterval(() => void this.checkDrive(), DRIVE_CHECK_MS);
    void this.checkDrive();
  }

  /** Only a HomeBase 3 has this report; the SDK answers any other station with an error. */
  private async checkDrive(): Promise<void> {
    if (this.dev?.model !== 'T8030') return;
    try {
      const storage = await this.eufyApp.client?.readStationStorage(this.sn);
      const problem = storage && driveProblem(storage);
      if (problem !== undefined && !this.hasCapability(PROBLEM)) {
        await this.addCapability(PROBLEM);
        await this.setCapabilityOptions(PROBLEM, { title: DRIVE_PROBLEM_TITLE });
      }
      if (storage && this.hasCapability(PROBLEM)) await this.setCapabilityValue(PROBLEM, problem ?? false);
      const figures = storage && storageFigures(storage);
      if (!figures) return;
      for (const key of ['total', 'used', 'free'] as const) {
        const id = STORAGE[key];
        if (!this.hasCapability(id)) await this.addCapability(id);
        await this.setCapabilityValue(id, figures[key]);
      }
    } catch (err) {
      if (!this.driveFailureLogged) this.log('no drive report', err);
      this.driveFailureLogged = true;
    }
  }

  override async onDeleted(): Promise<void> {
    this.homey.clearInterval(this.driveTimer);
    await super.onDeleted();
  }

  override async onUninit(): Promise<void> {
    this.homey.clearInterval(this.driveTimer);
    await super.onUninit();
  }
}
