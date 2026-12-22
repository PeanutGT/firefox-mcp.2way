/**
 * Tools to choose which browser the other tools control
 */

import { getDriverManager } from '../drivers/index.js';
import { BROWSER_MODES, isBrowserMode, type BrowserMode } from '../drivers/types.js';
import type { McpToolResponse } from '../types/common.js';
import { successResponse } from '../utils/response-helpers.js';
import { defineModule, defineToolHandler, type ToolDefinition } from './module.js';

export const switchBrowserModeTool = {
  name: 'switch_browser_mode',
  description:
    "Choose which browser the tools control: 'attached' is the user's everyday Firefox with its logins, 'new' is a clean separate Firefox. Page numbers and UIDs differ between modes. If the switch fails, the mode does not change.",
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        enum: BROWSER_MODES,
        description: 'Mode to switch to',
      },
    },
    required: ['mode'],
  },
} as const satisfies ToolDefinition;

export const getBrowserStatusTool = {
  name: 'get_browser_status',
  description: 'Show the current browser mode and whether each browser is connected.',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {},
  },
} as const satisfies ToolDefinition;

async function describeStatus(): Promise<string> {
  const manager = getDriverManager();
  const status = await manager.getStatus();
  const line = (mode: BrowserMode) =>
    `- ${mode}: ${status[mode].connected ? 'connected' : 'not connected'} (${status[mode].detail})`;
  return [`Current mode: ${manager.getMode()}`, ...BROWSER_MODES.map(line)].join('\n');
}

export const handleSwitchBrowserMode = defineToolHandler<typeof switchBrowserModeTool>(
  async function handleSwitchBrowserMode({ mode }): Promise<McpToolResponse> {
    if (!isBrowserMode(mode)) {
      throw new Error(`mode must be one of ${BROWSER_MODES.join(', ')}`);
    }
    const manager = getDriverManager();
    try {
      await manager.switchMode(mode);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not switch to "${mode}": ${reason}\n\n${await describeStatus()}`);
    }
    return successResponse(`Switched to "${mode}"\n${await describeStatus()}`);
  },
  false
);

export const handleGetBrowserStatus = defineToolHandler<typeof getBrowserStatusTool>(
  async function handleGetBrowserStatus(_args): Promise<McpToolResponse> {
    const driver = getDriverManager().getDriver();
    if (driver.mode === 'attached') {
      // Only listens for the extension. A failure is part of the reported status.
      await driver.connect().catch(() => {});
    }
    return successResponse(await describeStatus());
  },
  false
);

export const module = defineModule({
  name: 'mode',
  description: "Choose between the user's everyday Firefox and a separate clean one.",
  tools: [
    [switchBrowserModeTool, handleSwitchBrowserMode, { supportsAttachedMode: true }],
    [getBrowserStatusTool, handleGetBrowserStatus, { supportsAttachedMode: true }],
  ],
});
