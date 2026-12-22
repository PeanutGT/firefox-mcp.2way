import type { BrowserDriver, BrowserMode, DriverStatus } from './types.js';

export type Drivers = { [M in BrowserMode]: BrowserDriver & { readonly mode: M } };

/** Holds the active browser mode. Never changes it on its own. */
export class DriverManager {
  private mode: BrowserMode;

  constructor(
    private readonly drivers: Drivers,
    initialMode: BrowserMode
  ) {
    this.mode = initialMode;
  }

  getMode(): BrowserMode {
    return this.mode;
  }

  getDriver(): BrowserDriver {
    return this.drivers[this.mode];
  }

  /** Switch once the target browser is reachable. On failure the mode does not change. */
  async switchMode(mode: BrowserMode): Promise<void> {
    await this.drivers[mode].connect();
    this.mode = mode;
  }

  async getStatus(): Promise<Record<BrowserMode, DriverStatus>> {
    return {
      attached: await this.drivers.attached.getStatus(),
      new: await this.drivers.new.getStatus(),
    };
  }

  async close(): Promise<void> {
    await Promise.all(Object.values(this.drivers).map((driver) => driver.close()));
  }
}
