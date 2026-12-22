/**
 * Page navigation and management tools for MCP
 */

import type { BrowsingContext } from 'webdriver-bidi-protocol';
import { successResponse, previewExcerpt, truncationFooter } from '../utils/response-helpers.js';
import { saveOutput } from '../utils/save-output.js';
import { READINESS_STATES, isReadinessState } from '../firefox/pages.js';
import {
  defineModule,
  defineToolHandler,
  type JsonSchemaProperty,
  type ToolDefinition,
} from './module.js';
import type { McpToolResponse } from '../types/common.js';
import { ToolArgsOf } from '../types/tool-args.js';
import { formatPageList } from '../utils/page-list.js';

const DEFAULT_MAX_CONTENT_CHARS = 20_000;

const WAIT_DESCRIPTION =
  "When to return: 'none' (navigation started), 'interactive' (DOMContentLoaded), " +
  "'complete' (load event fired, including subresources). Omit for the default: " +
  "'interactive' for http/https/data/blob/file, 'none' for other schemes. Use " +
  "'complete' when the page must be fully loaded, e.g. before stopping a performance recording.";

const waitSchema = {
  type: 'string',
  enum: [...READINESS_STATES],
  description: WAIT_DESCRIPTION,
} as const satisfies JsonSchemaProperty;

/**
 * Validate the optional `wait` argument.
 *
 * An unknown value is rejected rather than ignored: silently falling back to the
 * default would leave the caller believing it waited for something it did not.
 */
function parseWait(value: unknown): BrowsingContext.ReadinessState | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isReadinessState(value)) {
    throw new Error(
      `wait must be one of ${READINESS_STATES.join(', ')} (got ${JSON.stringify(value)})`
    );
  }
  return value;
}

/** Echo the readiness state back only when the caller asked for one. */
function waitSuffix(wait: BrowsingContext.ReadinessState | undefined): string {
  return wait ? ` (waited for: ${wait})` : '';
}

function assertNonJavascriptURL(url: string) {
  if (!url || typeof url !== 'string') {
    throw new Error('url parameter is required and must be a string');
  }
  // url may be relative, so we pass a base URL
  if (new URL(url, 'https://example.com').protocol === 'javascript:') {
    throw new Error('javascript: URLs are not allowed');
  }
}

// Tool definitions
export const listPagesTool = {
  name: 'list_pages',
  description: 'List open tabs (index, title, URL). Selected tab is marked.',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {},
  },
} as const satisfies ToolDefinition;

export const newPageTool = {
  name: 'new_page',
  description: 'Open new tab at URL. Returns tab index.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'Target URL',
      },
      wait: waitSchema,
    },
    required: ['url'],
  },
} as const satisfies ToolDefinition;

export const navigatePageTool = {
  name: 'navigate_page',
  description: 'Navigate selected tab to URL.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'Target URL',
      },
      wait: waitSchema,
    },
    required: ['url'],
  },
} as const satisfies ToolDefinition;

export const selectPageTool = {
  name: 'select_page',
  description: 'Select active tab by index, URL, or title. Index takes precedence.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      pageIdx: {
        type: 'number',
        description: 'Tab index (0-based, most reliable)',
      },
      url: {
        type: 'string',
        description: 'URL substring (case-insensitive)',
      },
      title: {
        type: 'string',
        description: 'Title substring (case-insensitive)',
      },
    },
    required: [],
  },
} as const satisfies ToolDefinition;

export const closePageTool = {
  name: 'close_page',
  description: 'Close tab by index.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      pageIdx: {
        type: 'number',
        description: 'Tab index to close',
      },
    },
    required: ['pageIdx'],
  },
} as const satisfies ToolDefinition;

export const getPageTextTool = {
  name: 'get_page_text',
  description:
    'Get the visible text of the page (document.body.innerText). Caps at maxLength (default 20000 chars); saveTo saves the full text to a file.',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      maxLength: {
        type: 'number',
        description:
          'Max characters to return inline (default: 20000). Ignored when saveTo is used.',
      },
      saveTo: {
        type: ['boolean', 'string'],
        description:
          'Save the full untruncated text to a file instead of returning it inline. Pass a file path, an existing directory (generated file inside), or true (generated file under ~/.firefox-mcp/output/). Relative paths resolve against the current working directory.',
      },
      preview: {
        type: 'number',
        description:
          'Number of characters of the saved text to return inline as a preview when saveTo is used. Omit for no preview.',
      },
    },
  },
} as const satisfies ToolDefinition;

// Handlers
export const handleListPages = defineToolHandler<typeof listPagesTool>(
  async function handleListPages(_args): Promise<McpToolResponse> {
    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    await firefox.refreshTabs();
    const tabs = firefox.getTabs();
    const selectedIdx = firefox.getSelectedTabIdx();

    return successResponse(formatPageList(tabs, selectedIdx));
  },
  false
);

export const handleNewPage = defineToolHandler<typeof newPageTool>(
  async function handleNewPage(args): Promise<McpToolResponse> {
    const { url, wait } = args;

    assertNonJavascriptURL(url);

    const waitFor = parseWait(wait);

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    const newIdx = await firefox.createNewPage(url, waitFor);

    return successResponse(`new page [${newIdx}] → ${url}${waitSuffix(waitFor)}`);
  }
);

export const handleNavigatePage = defineToolHandler<typeof navigatePageTool>(
  async function handleNavigatePage(args): Promise<McpToolResponse> {
    const { url, wait } = args;

    assertNonJavascriptURL(url);

    const waitFor = parseWait(wait);

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    // Refresh tabs to get latest list
    await firefox.refreshTabs();
    const tabs = firefox.getTabs();
    const selectedIdx = firefox.getSelectedTabIdx();

    if (selectedIdx !== null && !tabs[selectedIdx]) {
      throw new Error('No page selected');
    }

    await firefox.navigate(url, waitFor);

    const target = selectedIdx === null ? 'privileged context' : `[${selectedIdx}]`;
    return successResponse(`${target} → ${url}${waitSuffix(waitFor)}`);
  }
);

export const handleSelectPage = defineToolHandler<typeof selectPageTool>(
  async function handleSelectPage(args): Promise<McpToolResponse> {
    const { pageIdx, url, title } = args;

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    // Refresh tabs to get latest list
    await firefox.refreshTabs();
    const tabs = firefox.getTabs();

    let selectedIdx: number;

    // Priority 1: Select by index
    if (typeof pageIdx === 'number') {
      selectedIdx = pageIdx;
    }
    // Priority 2: Select by URL pattern
    else if (url && typeof url === 'string') {
      const urlLower = url.toLowerCase();
      const foundIdx = tabs.findIndex((tab) => tab.url?.toLowerCase().includes(urlLower));
      if (foundIdx === -1) {
        throw new Error(`No page matching URL "${url}"`);
      }
      selectedIdx = foundIdx;
    }
    // Priority 3: Select by title pattern
    else if (title && typeof title === 'string') {
      const titleLower = title.toLowerCase();
      const foundIdx = tabs.findIndex((tab) => tab.title?.toLowerCase().includes(titleLower));
      if (foundIdx === -1) {
        throw new Error(`No page matching title "${title}"`);
      }
      selectedIdx = foundIdx;
    } else {
      throw new Error('Provide pageIdx, url, or title');
    }

    // Validate the selected index
    if (!tabs[selectedIdx]) {
      throw new Error(`Page [${selectedIdx}] not found`);
    }

    // Select the tab
    await firefox.selectTab(selectedIdx);

    return successResponse(`selected [${selectedIdx}]`);
  },
  false
);

export const handleClosePage = defineToolHandler<typeof closePageTool>(
  async function handleClosePage(args): Promise<McpToolResponse> {
    const { pageIdx } = args;

    if (typeof pageIdx !== 'number') {
      throw new Error('pageIdx parameter is required and must be a number');
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    // Refresh tabs to get latest list
    await firefox.refreshTabs();
    const tabs = firefox.getTabs();
    const pageToClose = tabs[pageIdx];

    if (!pageToClose) {
      throw new Error(`Page with index ${pageIdx} not found`);
    }

    await firefox.closeTab(pageIdx);

    return successResponse(`closed [${pageIdx}]`);
  }
);

async function respondWithContent(
  content: string,
  args: ToolArgsOf<typeof getPageTextTool>,
  baseName: string,
  extension: string
): Promise<McpToolResponse> {
  const { maxLength = DEFAULT_MAX_CONTENT_CHARS, saveTo, preview } = args;

  if (saveTo) {
    const saved = await saveOutput(
      content,
      saveTo === true ? undefined : saveTo,
      baseName,
      extension
    );
    let output = `${baseName} saved to: ${saved.path} (${(saved.bytes / 1024).toFixed(1)}KB)`;
    const excerpt = previewExcerpt(content, preview);
    if (excerpt) {
      output += '\nPreview:\n' + excerpt;
    }
    return successResponse(output);
  }

  // Always end with a status marker so the model can tell "this is everything"
  // from "this was cut" instead of inferring completeness from a missing footer.
  if (content.length <= maxLength) {
    return successResponse(content + `\n\n[full content, ${content.length} chars]`);
  }

  const footer = truncationFooter(content.length - maxLength, 'chars', [
    'maxLength to show more',
    'saveTo to save the full content to a file',
  ]);
  return successResponse(content.slice(0, maxLength) + '\n\n' + footer);
}

export const handleGetPageText = defineToolHandler<typeof getPageTextTool>(
  async function handleGetPageText(args): Promise<McpToolResponse> {
    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    const text = (await firefox.evaluate(
      'document.body ? document.body.innerText : document.documentElement.innerText'
    )) as string | null | undefined;

    return respondWithContent(text ?? '', args, 'page-text', 'txt');
  },
  false
);

export const module = defineModule({
  name: 'pages',
  description: 'Open, navigate, select, and close pages.',
  tools: [
    [listPagesTool, handleListPages],
    [newPageTool, handleNewPage],
    [navigatePageTool, handleNavigatePage],
    [selectPageTool, handleSelectPage],
    [closePageTool, handleClosePage],
    [getPageTextTool, handleGetPageText],
  ],
});
