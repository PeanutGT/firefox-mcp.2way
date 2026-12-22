/**
 * Browser-neutral driver interface. Tool handlers talk to this interface only,
 * so they do not depend on how the browser is reached.
 */

import type { BrowsingContext } from 'webdriver-bidi-protocol';

export const BROWSER_MODES = ['attached', 'new'] as const;

/**
 * - `attached`: the user's everyday Firefox, reached through the companion extension.
 * - `new`: a separate Firefox started and controlled over WebDriver BiDi.
 */
export type BrowserMode = (typeof BROWSER_MODES)[number];

export const DEFAULT_BROWSER_MODE: BrowserMode = 'attached';

export function isBrowserMode(value: unknown): value is BrowserMode {
  return BROWSER_MODES.some((mode) => mode === value);
}

export interface TabInfo {
  /** Number identifying the tab in tool calls. Not necessarily its position in the list. */
  index: number;
  title: string;
  url: string;
}

export interface TabList {
  tabs: TabInfo[];
  selectedIdx: number | null;
}

export interface DriverSnapshotOptions {
  includeAttributes: boolean;
  includeText: boolean;
  includeAll: boolean;
  maxDepth?: number | undefined;
  selector?: string | undefined;
  /** Keep long values untruncated, for snapshots saved to a file. */
  untruncated: boolean;
}

export interface DriverSnapshot {
  text: string;
  /** The page has more elements than the snapshot could hold. */
  truncated: boolean;
}

export interface ScreenshotOptions {
  fullPage?: boolean | undefined;
  uid?: string | undefined;
}

export interface WaitOptions {
  text?: string | undefined;
  selector?: string | undefined;
  gone: boolean;
  timeout: number;
}

export interface DriverStatus {
  connected: boolean;
  detail: string;
}

export interface BrowserDriver {
  readonly mode: BrowserMode;

  /** Make the browser reachable, or throw an error telling the user what to do. */
  connect(): Promise<void>;
  isConnected(): Promise<boolean>;
  getStatus(): Promise<DriverStatus>;
  close(): Promise<void>;

  listTabs(): Promise<TabList>;
  switchTab(index: number): Promise<void>;
  openTab(url: string, wait?: BrowsingContext.ReadinessState): Promise<number>;
  closeTab(index: number): Promise<void>;

  navigate(url: string, wait?: BrowsingContext.ReadinessState): Promise<void>;
  navigateHistory(direction: 'back' | 'forward'): Promise<void>;
  getCurrentUrl(): Promise<string>;
  getTitle(): Promise<string>;

  takeSnapshot(options: DriverSnapshotOptions): Promise<DriverSnapshot>;
  getPageContent(): Promise<string>;
  /** Returns a base64 encoded PNG. */
  captureScreenshot(options?: ScreenshotOptions): Promise<string>;
  /** Returns the time waited, in ms. */
  waitFor(options: WaitOptions): Promise<number>;

  clickByUid(uid: string, dblClick?: boolean): Promise<void>;
  fillByUid(uid: string, value: string): Promise<void>;
  fillFormByUid(elements: Array<{ uid: string; value: string }>): Promise<void>;
}
