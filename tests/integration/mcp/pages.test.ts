/**
 * Integration tests for URL validation in page tools, called through the MCP server
 */

import { expect } from 'vitest';
import { mcpTest } from '../../helpers/mcp.js';

mcpTest.override('mcpServerArgs', ['--tools', 'pages']);

// Forms the WHATWG URL parser normalizes to the javascript: scheme
const javascriptUrls = [
  'javascript:alert(1)',
  'JaVaScRiPt:alert(1)',
  '  javascript:alert(1)',
  '\tjavascript:alert(1)',
  '\n\rjavascript:alert(1)',
  'java\tscript:alert(1)',
  'java\nscript:alert(1)',
  'jav\r\nascript:alert(1)',
  '\u0001javascript:alert(1)',
  'javascript:alert(1)  ',
];

mcpTest.describe('URL validation', () => {
  mcpTest('new_page rejects javascript: URLs', async ({ mcp }) => {
    for (const url of javascriptUrls) {
      const result = await mcp.callTool('new_page', { url });
      expect(result.isError, JSON.stringify(url)).toBe(true);
      expect(result.text, JSON.stringify(url)).toContain('javascript: URLs are not allowed');
    }
  });

  mcpTest('navigate_page rejects javascript: URLs', async ({ mcp }) => {
    for (const url of javascriptUrls) {
      const result = await mcp.callTool('navigate_page', { url });
      expect(result.isError, JSON.stringify(url)).toBe(true);
      expect(result.text, JSON.stringify(url)).toContain('javascript: URLs are not allowed');
    }
  });
});
