/**
 * Asks one question in the Gemini web app, in a tab of the user's Firefox.
 */

import { ReadinessState } from '../firefox/bidi.js';
import type {
  AttachedTab,
  ExtensionDriver,
  FindResult,
  FoundElement,
} from '../drivers/extension-driver.js';
import {
  GEMINI_ACCOUNT_PREFIX,
  GEMINI_NEW_CHAT_PATH,
  GEMINI_ORIGIN,
  GEMINI_TARGETS,
  SIGN_IN_HOST,
  isQuotaNotice,
} from './selectors.js';

const POLL_MS = 500;
const PAGE_READY_TIMEOUT_MS = 20_000;
const SEND_READY_TIMEOUT_MS = 5_000;
/**
 * Gemini shows its prompt box before it can send. A question sent too early
 * looks sent, but never gets an answer.
 */
const PAGE_START_MS = 3_000;
/** Firefox needs a moment to notice that a window was uncovered. */
const VISIBLE_TIMEOUT_MS = 3_000;
/** How long the question may stay in the composer after the click before it counts as not sent. */
const SEND_ACCEPTED_TIMEOUT_MS = 10_000;

export type GeminiErrorCode =
  | 'DRIVER_NOT_ATTACHED'
  | 'TAB_NOT_FOUND'
  | 'LOGIN_REQUIRED'
  | 'QUOTA_REACHED'
  | 'SELECTOR_MISMATCH'
  | 'TIMEOUT'
  | 'BUSY_LOCKED'
  | 'DRAFT_PRESENT'
  | 'WINDOW_HIDDEN'
  | 'INVALID_ARGUMENT'
  | 'UNEXPECTED_ERROR';

export class GeminiError extends Error {
  constructor(
    readonly code: GeminiErrorCode,
    message: string,
    /** What Gemini had answered so far. */
    readonly partialText = ''
  ) {
    super(message);
  }
}

export interface AskOptions {
  prompt: string;
  newChat: boolean;
  openIfMissing: boolean;
  showWindow: boolean;
  timeoutMs: number;
  stabilityMs: number;
}

export interface AskProgress {
  /** Set right before the click which sends the question. */
  promptSent: boolean;
  url: string | null;
}

type Page = FindResult<keyof typeof GEMINI_TARGETS>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const squash = (text: string) => text.replace(/[\s\u200b\ufeff]+/g, '');

/** Tests serve a stand-in page. Only loopback is accepted, so prompts cannot be sent elsewhere. */
export function resolveGeminiOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.GEMINI_WEB_TEST_ORIGIN;
  if (!override) {
    return GEMINI_ORIGIN;
  }
  if (!URL.canParse(override) || new URL(override).hostname !== '127.0.0.1') {
    throw new Error('GEMINI_WEB_TEST_ORIGIN must be a http://127.0.0.1 address');
  }
  return new URL(override).origin;
}

export async function findGeminiTab(
  driver: ExtensionDriver
): Promise<{ index: number; url: string } | null> {
  const origin = resolveGeminiOrigin();
  const { tabs, selectedIdx } = await driver.listTabs();
  const candidates = tabs.filter(({ url }) => URL.canParse(url) && new URL(url).origin === origin);
  return candidates.find(({ index }) => index === selectedIdx) ?? candidates[0] ?? null;
}

export async function readPage(tab: AttachedTab): Promise<Page> {
  return await tab.find(GEMINI_TARGETS);
}

/** False once the tab was redirected, or the user went to another site with it. */
function isGemini(page: Page): boolean {
  return new URL(page.url).origin === resolveGeminiOrigin();
}

export function isSignedOut(page: Page): boolean {
  return new URL(page.url).hostname === SIGN_IN_HOST || page.matches.signIn !== null;
}

export function quotaNotice(page: Page): string {
  const text = page.matches.notice?.content ?? '';
  return isQuotaNotice(text) ? text.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
}

async function openTab(driver: ExtensionDriver, openIfMissing: boolean): Promise<AttachedTab> {
  const existing = await findGeminiTab(driver);
  if (existing) {
    return driver.getTab(existing.index);
  }
  if (!openIfMissing) {
    throw new GeminiError(
      'TAB_NOT_FOUND',
      'No Gemini tab is open. Open one, or set open_if_missing to true.'
    );
  }
  const tabId = await driver.openTab(
    resolveGeminiOrigin() + GEMINI_NEW_CHAT_PATH,
    ReadinessState.Complete
  );
  await sleep(PAGE_START_MS);
  return driver.getTab(tabId);
}

/** Poll until `isReady` accepts the page. Returns the last page read either way. */
async function waitForPage(
  tab: AttachedTab,
  timeoutMs: number,
  isReady: (page: Page) => boolean
): Promise<Page> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const page = await readPage(tab);
    if (isReady(page) || Date.now() >= deadline) {
      return page;
    }
    await sleep(POLL_MS);
  }
}

async function waitForComposer(
  tab: AttachedTab,
  timeoutMs: number
): Promise<{ page: Page; composer: FoundElement }> {
  const page = await waitForPage(
    tab,
    timeoutMs,
    (current) => isSignedOut(current) || (isGemini(current) && current.matches.composer !== null)
  );
  if (isSignedOut(page)) {
    throw new GeminiError('LOGIN_REQUIRED', 'Sign in to Gemini in Firefox, then try again.');
  }
  const { composer } = page.matches;
  // Never type the question into another site.
  if (!isGemini(page)) {
    throw new GeminiError('TAB_NOT_FOUND', 'The Gemini tab went to another site.');
  }
  if (!composer) {
    throw new GeminiError(
      'SELECTOR_MISMATCH',
      'The Gemini prompt box was not found. The page may have changed: see src/gemini/selectors.ts.'
    );
  }
  return { page, composer };
}

/**
 * Firefox pauses hidden pages. Gemini then shows the question as sent, but
 * does not send it, and never answers.
 */
function assertVisible(page: Page): void {
  if (!page.visible) {
    throw new GeminiError(
      'WINDOW_HIDDEN',
      'Firefox is minimized or covered by other windows, where Gemini does not answer. ' +
        'Nothing was sent. Uncover a part of its window, or set show_window to true to bring it to the front.'
    );
  }
}

async function ensureVisible(tab: AttachedTab, showWindow: boolean): Promise<void> {
  let page = await waitForPage(tab, POLL_MS, ({ visible }) => visible);
  if (typeof page.visible !== 'boolean') {
    throw new GeminiError(
      'UNEXPECTED_ERROR',
      'The MCP 2way extension in Firefox is older than 0.3.0. Install the new version.'
    );
  }
  if (!page.visible && showWindow) {
    await tab.showWindow();
    page = await waitForPage(tab, VISIBLE_TIMEOUT_MS, ({ visible }) => visible);
  }
  assertVisible(page);
}

function assertIdle({ page, composer }: { page: Page; composer: FoundElement }): void {
  if (page.matches.stop) {
    throw new GeminiError('BUSY_LOCKED', 'Gemini is still answering another question in this tab.');
  }
  if (squash(composer.content) !== '') {
    throw new GeminiError(
      'DRAFT_PRESENT',
      'The Gemini prompt box already has text, which was left untouched. Send or clear it first.'
    );
  }
}

/** Type the question, and return the send button once the page accepts it. */
async function enterPrompt(
  tab: AttachedTab,
  { page, composer }: { page: Page; composer: FoundElement },
  prompt: string,
  timeoutMs: number
): Promise<{ page: Page; send: FoundElement }> {
  await tab.fill(composer.uid, page.documentId, prompt);
  const isEntered = ({ matches }: Page) =>
    squash(matches.composer?.content ?? '') === squash(prompt);
  const filled = await waitForPage(
    tab,
    timeoutMs,
    (current) =>
      isEntered(current) && current.matches.send !== null && !current.matches.send.disabled
  );
  const { send } = filled.matches;
  if (isEntered(filled) && send && !send.disabled) {
    return { page: filled, send };
  }
  const notice = quotaNotice(filled);
  if (notice) {
    throw new GeminiError('QUOTA_REACHED', notice);
  }
  throw new GeminiError(
    'SELECTOR_MISMATCH',
    isEntered(filled)
      ? 'The Gemini send button was not found or stayed disabled.'
      : 'The Gemini prompt box did not keep the whole question. It may be too long.'
  );
}

async function clearPrompt(tab: AttachedTab): Promise<void> {
  const page = await readPage(tab);
  if (page.matches.composer) {
    await tab.fill(page.matches.composer.uid, page.documentId, '');
  }
}

/** Wait until the answer which follows `before` stays the same for `stabilityMs`. */
async function waitForAnswer(
  tab: AttachedTab,
  before: Page,
  { prompt, stabilityMs }: AskOptions,
  deadline: number,
  progress: AskProgress
): Promise<string> {
  const sentAt = Date.now();
  let text = '';
  let quietSince = Date.now();
  for (;;) {
    const page = await readPage(tab);
    const now = Date.now();
    progress.url = page.url;
    const { response, stop, composer } = page.matches;
    if (page.documentId !== before.documentId) {
      throw new GeminiError(
        'UNEXPECTED_ERROR',
        'The Gemini page was reloaded before it finished answering.',
        text
      );
    }
    const isNew = response !== null && response.uid !== before.matches.response?.uid;
    const current = isNew ? response.content : '';
    if (stop || current !== text) {
      quietSince = now;
    }
    text = current;

    const isQuiet = now - quietSince >= stabilityMs;
    if (isQuiet && text !== '') {
      return text;
    }
    const notice = quotaNotice(page);
    const isNewNotice = notice !== '' && notice !== quotaNotice(before);
    if (isQuiet && isNewNotice) {
      throw new GeminiError('QUOTA_REACHED', notice);
    }
    if (
      isQuiet &&
      now - sentAt >= SEND_ACCEPTED_TIMEOUT_MS &&
      squash(composer?.content ?? '') === squash(prompt)
    ) {
      progress.promptSent = false;
      throw new GeminiError('SELECTOR_MISMATCH', 'Gemini did not react to the send button.');
    }
    if (now >= deadline) {
      throw notice && text === ''
        ? new GeminiError('QUOTA_REACHED', notice)
        : new GeminiError(
            'TIMEOUT',
            page.visible
              ? 'Gemini did not finish answering in time.'
              : 'Gemini did not finish answering, as the Firefox window was hidden meanwhile.',
            text
          );
    }
    await sleep(Math.min(POLL_MS, deadline - now));
  }
}

export async function askGemini(
  driver: ExtensionDriver,
  options: AskOptions,
  progress: AskProgress
): Promise<string> {
  const deadline = Date.now() + options.timeoutMs;
  const remaining = (max: number) => Math.max(0, Math.min(max, deadline - Date.now()));

  const tab = await openTab(driver, options.openIfMissing);
  await tab.activate();
  await ensureVisible(tab, options.showWindow);
  let ready = await waitForComposer(tab, remaining(PAGE_READY_TIMEOUT_MS));
  progress.url = ready.page.url;
  assertIdle(ready);
  if (options.newChat) {
    const account = GEMINI_ACCOUNT_PREFIX.exec(new URL(ready.page.url).pathname)?.[0] ?? '';
    await tab.navigate(
      resolveGeminiOrigin() + account + GEMINI_NEW_CHAT_PATH,
      ReadinessState.Complete
    );
    await sleep(PAGE_START_MS);
    ready = await waitForComposer(tab, remaining(PAGE_READY_TIMEOUT_MS));
    progress.url = ready.page.url;
    assertIdle(ready);
  }

  try {
    const { page, send } = await enterPrompt(
      tab,
      ready,
      options.prompt,
      remaining(SEND_READY_TIMEOUT_MS)
    );
    assertVisible(page);
    progress.promptSent = true;
    await tab.click(send.uid, page.documentId);
    return await waitForAnswer(tab, page, options, deadline, progress);
  } catch (error) {
    if (!progress.promptSent) {
      await clearPrompt(tab).catch(() => {});
    }
    throw error;
  }
}
