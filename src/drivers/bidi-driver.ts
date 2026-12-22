import type { BrowsingContext } from 'webdriver-bidi-protocol';
import type { FirefoxDevTools } from '../firefox/index.js';
import { formatSnapshotTree, type FormatOptions } from '../firefox/snapshot/formatter.js';
import type {
  BrowserDriver,
  DriverSnapshot,
  DriverSnapshotOptions,
  DriverStatus,
  ScreenshotOptions,
  TabList,
  WaitOptions,
} from './types.js';

/** Resolves the Firefox instance owned by the server, which starts it on first use. */
export interface FirefoxProvider {
  getFirefox(): Promise<FirefoxDevTools>;
  getFirefoxIfRunning(): Promise<FirefoxDevTools | null>;
  resetFirefox(): Promise<void>;
}

/** Mode `new`: forwards to the WebDriver BiDi client. */
export class BiDiDriver implements BrowserDriver {
  readonly mode = 'new';

  constructor(private readonly provider: FirefoxProvider) {}

  async connect(): Promise<void> {
    await this.provider.getFirefox();
  }

  async isConnected(): Promise<boolean> {
    const firefox = await this.provider.getFirefoxIfRunning();
    return firefox?.isConnected() ?? false;
  }

  async getStatus(): Promise<DriverStatus> {
    const connected = await this.isConnected();
    return {
      connected,
      detail: connected
        ? 'WebDriver BiDi session active'
        : 'Firefox not started (starts on the first tool call in this mode)',
    };
  }

  async close(): Promise<void> {
    await this.provider.resetFirefox();
  }

  async listTabs(): Promise<TabList> {
    const firefox = await this.provider.getFirefox();
    await firefox.refreshTabs();
    return {
      tabs: firefox.getTabs().map(({ title, url }, index) => ({ index, title, url })),
      selectedIdx: firefox.getSelectedTabIdx(),
    };
  }

  async switchTab(index: number): Promise<void> {
    const firefox = await this.provider.getFirefox();
    await firefox.selectTab(index);
  }

  async openTab(url: string, wait?: BrowsingContext.ReadinessState): Promise<number> {
    const firefox = await this.provider.getFirefox();
    return await firefox.createNewPage(url, wait);
  }

  async closeTab(index: number): Promise<void> {
    const firefox = await this.provider.getFirefox();
    await firefox.closeTab(index);
  }

  async navigate(url: string, wait?: BrowsingContext.ReadinessState): Promise<void> {
    const firefox = await this.provider.getFirefox();
    await firefox.navigate(url, wait);
  }

  async navigateHistory(direction: 'back' | 'forward'): Promise<void> {
    const firefox = await this.provider.getFirefox();
    await (direction === 'back' ? firefox.navigateBack() : firefox.navigateForward());
  }

  async getCurrentUrl(): Promise<string> {
    return (await this.selectedTab()).url;
  }

  async getTitle(): Promise<string> {
    return (await this.selectedTab()).title;
  }

  async takeSnapshot(options: DriverSnapshotOptions): Promise<DriverSnapshot> {
    const firefox = await this.provider.getFirefox();
    const { includeAll, selector } = options;
    const snapshot = await firefox.takeSnapshot(
      includeAll || selector
        ? { ...(includeAll ? { includeAll } : {}), ...(selector ? { selector } : {}) }
        : undefined
    );
    const format: FormatOptions = {
      includeAttributes: options.includeAttributes,
      includeText: options.includeText,
      ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
      ...(options.untruncated ? { maxAttrLength: Infinity } : {}),
    };
    return {
      text: formatSnapshotTree(snapshot.json.root, 0, format),
      truncated: snapshot.json.truncated === true,
    };
  }

  async getPageContent(): Promise<string> {
    const firefox = await this.provider.getFirefox();
    const text = (await firefox.evaluate(
      'document.body ? document.body.innerText : document.documentElement.innerText'
    )) as string | null | undefined;
    return text ?? '';
  }

  async captureScreenshot({ uid, fullPage }: ScreenshotOptions = {}): Promise<string> {
    const firefox = await this.provider.getFirefox();
    return uid === undefined
      ? await firefox.takeScreenshotPage(fullPage === true)
      : await firefox.takeScreenshotByUid(uid);
  }

  async waitFor(options: WaitOptions): Promise<number> {
    const firefox = await this.provider.getFirefox();
    return await firefox.waitFor(options);
  }

  async clickByUid(uid: string, dblClick?: boolean): Promise<void> {
    const firefox = await this.provider.getFirefox();
    await firefox.clickByUid(uid, dblClick);
  }

  async fillByUid(uid: string, value: string): Promise<void> {
    const firefox = await this.provider.getFirefox();
    await firefox.fillByUid(uid, value);
  }

  async fillFormByUid(elements: Array<{ uid: string; value: string }>): Promise<void> {
    const firefox = await this.provider.getFirefox();
    await firefox.fillFormByUid(elements);
  }

  private async selectedTab() {
    const { tabs, selectedIdx } = await this.listTabs();
    const tab = selectedIdx === null ? undefined : tabs[selectedIdx];
    if (!tab) {
      throw new Error('No page selected');
    }
    return tab;
  }
}
