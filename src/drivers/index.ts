/**
 * Browser drivers and the manager shared by the tool handlers.
 */

import { ActionGuard, blockDomains, parseDomainList } from './action-guard.js';
import { BiDiDriver, type FirefoxProvider } from './bidi-driver.js';
import { ExtensionDriver } from './extension-driver.js';
import { DriverManager } from './manager.js';
import {
  BROWSER_MODES,
  DEFAULT_BROWSER_MODE,
  isBrowserMode,
  type BrowserDriver,
  type BrowserMode,
} from './types.js';

export const DEFAULT_EXTENSION_PORT = 8089;

export interface DriverSettings {
  mode: BrowserMode;
  extensionPort: number;
  extensionSecret: string | undefined;
  blockedDomains: string[];
}

// Imported lazily, as the server module imports the tools which import this one.
const firefoxProvider: FirefoxProvider = {
  getFirefox: async () => (await import('../index.js')).getFirefox(),
  getFirefoxIfRunning: async () => (await import('../index.js')).getFirefoxIfRunning(),
  resetFirefox: async () => (await import('../index.js')).resetFirefox(),
};

let manager: DriverManager | null = null;

/** Read the settings from the environment. CLI arguments, when given, take precedence. */
export function resolveDriverSettings(
  env: NodeJS.ProcessEnv,
  cli: { browserMode?: string | undefined; extensionPort?: number | undefined } = {}
): DriverSettings {
  const mode = cli.browserMode ?? (env.BROWSER_MODE || DEFAULT_BROWSER_MODE);
  if (!isBrowserMode(mode)) {
    throw new Error(`Browser mode must be one of ${BROWSER_MODES.join(', ')} (got "${mode}")`);
  }
  const port = cli.extensionPort ?? Number(env.EXTENSION_PORT || DEFAULT_EXTENSION_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('EXTENSION_PORT must be an integer between 1024 and 65535');
  }
  return {
    mode,
    extensionPort: port,
    extensionSecret: env.EXTENSION_SECRET?.trim() || undefined,
    blockedDomains: parseDomainList(env.EXTENSION_BLOCKED_DOMAINS),
  };
}

export function configureDrivers(settings: DriverSettings): DriverManager {
  const { mode, extensionPort: port, extensionSecret: secret, blockedDomains } = settings;
  const guard = new ActionGuard(blockedDomains.length > 0 ? [blockDomains(blockedDomains)] : []);
  manager = new DriverManager(
    {
      attached: new ExtensionDriver({ port, secret, guard }),
      new: new BiDiDriver(firefoxProvider),
    },
    mode
  );
  return manager;
}

export function getDriverManager(): DriverManager {
  return manager ?? configureDrivers(resolveDriverSettings(process.env));
}

export function getDriver(): BrowserDriver {
  return getDriverManager().getDriver();
}
