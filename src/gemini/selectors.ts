/**
 * Everything which depends on the markup and wording of gemini.google.com.
 * When the site changes, this should be the only file to update.
 *
 * Selectors are tried in order. Prefer roles, labels and custom element names
 * over class names.
 */

import type { FindTarget } from '../drivers/extension-driver.js';

export const GEMINI_ORIGIN = 'https://gemini.google.com';
export const GEMINI_NEW_CHAT_PATH = '/app';
/** Path prefix which selects one of several signed-in Google accounts, such as /u/1. */
export const GEMINI_ACCOUNT_PREFIX = /^\/u\/\d+(?=\/)/;
export const SIGN_IN_HOST = 'accounts.google.com';

const RESPONSE = 'model-response, [data-test-id="model-response"]';

export const GEMINI_TARGETS = {
  composer: {
    selectors: [
      'rich-textarea [contenteditable="true"][role="textbox"]',
      'rich-textarea [contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
    ],
    content: 'text',
  },
  send: {
    selectors: [
      'button[aria-label="Send message" i]',
      'button[aria-label="傳送訊息"]',
      'button[aria-label="发送消息"]',
      'button[data-test-id="send-button"]',
      'button.send-button:not(.stop)',
    ],
  },
  stop: {
    selectors: [
      'button[aria-label="Stop response" i]',
      'button[aria-label="Stop generating" i]',
      'button[aria-label^="停止"]',
      'button.send-button.stop',
    ],
  },
  response: {
    selectors: [
      'model-response message-content:not(model-thoughts message-content)',
      '[data-test-id="model-response"]',
      'model-response',
    ],
    content: 'markdown',
    exclude:
      'button, [role="button"], [role="menu"], mat-icon, model-thoughts, message-actions, ' +
      '.code-block-decoration, .table-footer, source-footnote, sources-carousel-inline',
  },
  signIn: {
    selectors: [`a[href*="${SIGN_IN_HOST}/ServiceLogin"]`, `a[href*="${SIGN_IN_HOST}/signin"]`],
  },
  notice: {
    selectors: [
      '[role="alert"], [role="alertdialog"], [role="status"], [role="dialog"], ' +
        '[aria-live="assertive"], [aria-live="polite"], simple-snack-bar',
    ],
    notWithin: RESPONSE,
    content: 'allText',
  },
} as const satisfies Record<string, FindTarget>;

/** Wording of the notices shown once the usage limit is reached. */
const QUOTA_PATTERNS = [
  /(reached|hit|exceeded) (your|the) .{0,40}(limit|quota)/i,
  /(limit|quota) (resets|will reset)/i,
  /(已達|已用完|達到|用盡).{0,20}(上限|限制|額度|用量)/,
  /(已达|已用完|达到|用尽).{0,20}(上限|限制|额度|用量)/,
];

export function isQuotaNotice(text: string): boolean {
  return QUOTA_PATTERNS.some((pattern) => pattern.test(text));
}
