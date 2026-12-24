import type { BrowsingContext } from 'webdriver-bidi-protocol';
import type { ActionGuard } from './action-guard.js';
import { ExtensionServer, MIN_SECRET_LENGTH } from './extension-server.js';
import type {
  BrowserDriver,
  DriverSnapshot,
  DriverSnapshotOptions,
  DriverStatus,
  ScreenshotOptions,
  TabInfo,
  TabList,
  WaitOptions,
} from './types.js';

const REQUEST_TIMEOUT_MS = 15_000;
// Longer than the page load timeout of the extension, which reports a clearer error.
const NAVIGATION_TIMEOUT_MS = 40_000;
const WAIT_POLL_MS = 200;

const NO_SELECTION_MESSAGE =
  'No page selected, or the selected tab was closed. Use list_pages and select_page.';

export interface FindTarget {
  /** In order of preference. The first one with a visible match is used. */
  selectors: readonly string[];
  /** Ignore matches inside elements matching this selector. */
  notWithin?: string;
  /** What to read: the last match as Markdown or text, or the text of all matches. */
  content?: 'markdown' | 'text' | 'allText';
  /** Leave descendants matching this selector out of the Markdown. */
  exclude?: string;
}

export interface FoundElement {
  uid: string;
  disabled: boolean;
  content: string;
}

export interface FindResult<N extends string = string> {
  documentId: string;
  url: string;
  /** False if the tab is in the background, or its window is minimized or covered. */
  visible: boolean;
  matches: Record<N, FoundElement | null>;
}

/** Acts on a given tab, whichever tab is selected. */
export interface AttachedTab {
  activate(): Promise<void>;
  /** Bring the window to the front, over other programs if the system allows it. */
  showWindow(): Promise<void>;
  navigate(url: string, wait?: BrowsingContext.ReadinessState): Promise<void>;
  find<N extends string>(targets: Record<N, FindTarget>): Promise<FindResult<N>>;
  click(uid: string, documentId: string): Promise<void>;
  fill(uid: string, documentId: string, value: string): Promise<void>;
}

export interface ExtensionDriverOptions {
  port: number;
  secret: string | undefined;
  guard: ActionGuard;
}

interface ExtensionTab {
  id: number;
  title: string;
  url: string;
  active: boolean;
}

interface ExtensionSnapshot {
  documentId: string;
  title: string;
  url: string;
  elements: string[];
  text: string;
  truncated: boolean;
}

/**
 * Mode `attached`: forwards to the companion extension.
 *
 * Tabs are numbered with their Firefox tab id rather than their position: the
 * user opens, moves and closes tabs meanwhile, and a position could then point
 * to another tab than the one which was listed.
 */
export class ExtensionDriver implements BrowserDriver {
  readonly mode = 'attached';

  private readonly server: ExtensionServer | null;
  private lastError: string | null = null;
  private instanceId: string | null = null;
  /** undefined until first used, null once the selected tab is gone. */
  private selectedTab: number | null | undefined = undefined;
  /** Document each tab showed in its last snapshot, so that UIDs of another one are refused. */
  private readonly snapshotDocuments = new Map<number, string>();

  constructor(private readonly options: ExtensionDriverOptions) {
    const { port, secret } = options;
    this.server =
      secret && secret.length >= MIN_SECRET_LENGTH ? new ExtensionServer({ port, secret }) : null;
    if (this.server) {
      this.server.onConnection = (instanceId) => {
        if (this.instanceId !== null && this.instanceId !== instanceId) {
          this.selectedTab = null;
          this.snapshotDocuments.clear();
        }
        this.instanceId = instanceId;
      };
    }
  }

  async connect(): Promise<void> {
    try {
      if (!this.server) {
        throw new Error(
          `EXTENSION_SECRET is ${this.options.secret ? `shorter than ${MIN_SECRET_LENGTH} characters` : 'not set'}. ` +
            'Copy the secret from the options page of the Firefox extension to the env section of ' +
            'the MCP server configuration, then restart the MCP client.'
        );
      }
      await this.server.start();
      await this.server.waitForConnection();
      this.lastError = null;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async isConnected(): Promise<boolean> {
    return this.server?.isConnected() ?? false;
  }

  async getStatus(): Promise<DriverStatus> {
    const connected = await this.isConnected();
    const endpoint = `ws://127.0.0.1:${this.options.port}`;
    if (connected) {
      return { connected, detail: `extension connected on ${endpoint}` };
    }
    const detail =
      this.lastError ??
      (this.server?.isListening()
        ? `waiting for the extension on ${endpoint}`
        : 'not started (starts on the first tool call in this mode)');
    return { connected, detail };
  }

  async close(): Promise<void> {
    await this.server?.close();
  }

  async listTabs(): Promise<TabList> {
    const tabs = (await this.send('listTabs')) as ExtensionTab[];
    if (this.selectedTab === undefined) {
      this.selectedTab = tabs.find((tab) => tab.active)?.id ?? null;
    } else if (!tabs.some((tab) => tab.id === this.selectedTab)) {
      this.selectedTab = null;
    }
    return {
      tabs: tabs.map(({ id, title, url }) => ({ index: id, title, url })),
      selectedIdx: this.selectedTab,
    };
  }

  async switchTab(index: number): Promise<void> {
    await this.send('switchTab', { tabId: index }, NAVIGATION_TIMEOUT_MS);
    this.selectedTab = index;
  }

  async openTab(url: string, wait?: BrowsingContext.ReadinessState): Promise<number> {
    await this.guard('openTab', url, { url });
    const { tabId, error } = (await this.send('openTab', { url, wait }, NAVIGATION_TIMEOUT_MS)) as {
      tabId: number;
      error?: string;
    };
    this.selectedTab = tabId;
    if (error) {
      throw new Error(`Opened tab [${tabId}], but ${error}`);
    }
    return tabId;
  }

  async closeTab(index: number): Promise<void> {
    await this.send('closeTab', { tabId: index });
    this.snapshotDocuments.delete(index);
    if (this.selectedTab === index) {
      this.selectedTab = null;
    }
  }

  async navigate(url: string, wait?: BrowsingContext.ReadinessState): Promise<void> {
    const tabId = await this.requireSelectedTab();
    await this.guard('navigate', url, { url });
    await this.send('navigate', { tabId, url, wait }, NAVIGATION_TIMEOUT_MS);
  }

  async navigateHistory(direction: 'back' | 'forward'): Promise<void> {
    await this.sendToPage('navigateHistory', { direction }, NAVIGATION_TIMEOUT_MS);
  }

  async getCurrentUrl(): Promise<string> {
    return (await this.getSelectedTabInfo()).url;
  }

  async getTitle(): Promise<string> {
    return (await this.getSelectedTabInfo()).title;
  }

  async takeSnapshot(options: DriverSnapshotOptions): Promise<DriverSnapshot> {
    const { includeText, selector, untruncated, includeAttributes, includeAll, maxDepth } = options;
    const tabId = await this.requireSelectedTab();
    const snapshot = (await this.sendToPage('snapshot', {
      includeText,
      selector,
      untruncated,
    })) as ExtensionSnapshot;
    this.snapshotDocuments.set(tabId, snapshot.documentId);

    const ignored = Object.entries({ includeAttributes, includeAll, maxDepth })
      .filter(([, value]) => value !== undefined && value !== false)
      .map(([name]) => name);
    const lines = [
      `Page: ${snapshot.title}`,
      `URL: ${snapshot.url}`,
      ...(ignored.length > 0 ? [`(ignored in attached mode: ${ignored.join(', ')})`] : []),
      '',
      ...(snapshot.elements.length > 0 ? snapshot.elements : ['(no interactive elements)']),
      ...(snapshot.text ? ['', 'Text:', snapshot.text] : []),
    ];
    return { text: lines.join('\n'), truncated: snapshot.truncated };
  }

  async getPageContent(): Promise<string> {
    return (await this.sendToPage('pageText')) as string;
  }

  async captureScreenshot({ uid, fullPage }: ScreenshotOptions = {}): Promise<string> {
    const dataUrl = (await this.sendToPage('screenshot', {
      fullPage,
      ...(uid === undefined ? {} : await this.uidParams(uid)),
    })) as string;
    return dataUrl.replace(/^data:image\/png;base64,/, '');
  }

  async waitFor({ text, selector, gone, timeout }: WaitOptions): Promise<number> {
    const started = Date.now();
    for (;;) {
      const present = (await this.sendToPage('isPresent', { text, selector })) as boolean;
      const waited = Date.now() - started;
      if (present !== gone) {
        return waited;
      }
      if (waited >= timeout) {
        const target = selector ? `selector ${selector}` : `text "${text}"`;
        throw new Error(
          `${target} ${gone ? 'was still there' : 'did not appear'} after ${timeout} ms`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
    }
  }

  async clickByUid(uid: string, dblClick = false): Promise<void> {
    await this.sendToPage('click', { ...(await this.uidParams(uid)), dblClick });
  }

  async fillByUid(uid: string, value: string): Promise<void> {
    await this.sendToPage('fill', { ...(await this.uidParams(uid)), value });
  }

  async fillFormByUid(elements: Array<{ uid: string; value: string }>): Promise<void> {
    for (const { uid, value } of elements) {
      await this.fillByUid(uid, value);
    }
  }

  getTab(tabId: number): AttachedTab {
    const send = (method: string, params: Record<string, unknown> = {}, timeoutMs?: number) =>
      this.sendToTab(tabId, method, params, timeoutMs);
    return {
      activate: async () => void (await send('switchTab', {}, NAVIGATION_TIMEOUT_MS)),
      showWindow: async () => void (await send('showWindow')),
      navigate: async (url, wait) => {
        await this.guard('navigate', url, { url });
        await this.send('navigate', { tabId, url, wait }, NAVIGATION_TIMEOUT_MS);
      },
      find: async <N extends string>(targets: Record<N, FindTarget>) =>
        (await send('find', { targets })) as FindResult<N>,
      click: async (uid, documentId) => void (await send('click', { uid, documentId })),
      fill: async (uid, documentId, value) => void (await send('fill', { uid, documentId, value })),
    };
  }

  private async getSelectedTabInfo(): Promise<TabInfo> {
    const { tabs, selectedIdx } = await this.listTabs();
    const tab = tabs.find(({ index }) => index === selectedIdx);
    if (!tab) {
      throw new Error(NO_SELECTION_MESSAGE);
    }
    return tab;
  }

  private async requireSelectedTab(): Promise<number> {
    return this.selectedTab ?? (await this.getSelectedTabInfo()).index;
  }

  private async uidParams(uid: string): Promise<{ uid: string; documentId: string }> {
    const documentId = this.snapshotDocuments.get(await this.requireSelectedTab());
    if (!documentId) {
      throw new Error(`UID ${uid} is stale: this page has no snapshot`);
    }
    return { uid, documentId };
  }

  private async guard(action: string, url: string, params: Record<string, unknown>): Promise<void> {
    await this.options.guard.check({ action, url, params });
  }

  /** Run a command on the selected tab, once the guard accepted it for the page it shows. */
  private async sendToPage(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number
  ): Promise<unknown> {
    return await this.sendToTab(await this.requireSelectedTab(), method, params, timeoutMs);
  }

  private async sendToTab(
    tabId: number,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<unknown> {
    if (!this.options.guard.isEmpty()) {
      const { tabs } = await this.listTabs();
      const tab = tabs.find(({ index }) => index === tabId);
      if (!tab) {
        throw new Error(NO_SELECTION_MESSAGE);
      }
      await this.guard(method, tab.url, params);
    }
    return await this.send(method, { ...params, tabId }, timeoutMs);
  }

  private async send(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = REQUEST_TIMEOUT_MS
  ): Promise<unknown> {
    await this.connect();
    return await this.server!.request(method, params, timeoutMs);
  }
}
