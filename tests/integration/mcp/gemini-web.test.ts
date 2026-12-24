/**
 * Integration tests for the Gemini tools, against a local stand-in for
 * gemini.google.com. Nothing is sent to Google.
 */

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FirefoxClient } from '@/firefox/index.js';
import { freePort, startFirefoxWithExtension } from '../../helpers/attached.js';
import { closeFirefox, fixturesPath } from '../../helpers/firefox.js';
import { startMcpServer, type McpTestServer } from '../../helpers/mcp.js';

const FAST = { stability_ms: 1000, timeout_sec: 20 };

type AskArgs = Parameters<typeof askArgs>[0];
const askArgs = (args: {
  prompt: string;
  new_chat?: boolean;
  open_if_missing?: boolean;
  show_window?: boolean;
  timeout_sec?: number;
  stability_ms?: number;
  max_chars?: number;
}) => ({ ...FAST, ...args });

describe('Gemini tools', () => {
  let web: Server;
  let baseUrl: string;
  let firefox: FirefoxClient;
  let mcp: McpTestServer;

  const ask = async (args: AskArgs) => {
    const { text, isError } = await mcp.callTool('ask_gemini_web', askArgs(args));
    const result = JSON.parse(text);
    expect(isError).toBe(result.status === 'error');
    return result;
  };
  const status = async () =>
    JSON.parse((await mcp.callTool('get_gemini_web_status', {})).text) as Record<string, any>;
  const inPage = async (expression: string) => {
    await firefox.refreshTabs();
    await firefox.selectTab(firefox.getTabs().findIndex(({ url }) => url.startsWith(baseUrl)));
    return await firefox.evaluate(expression);
  };
  const open = async (query = '') => {
    const result = await mcp.callTool('new_page', { url: `${baseUrl}/app${query}` });
    expect(result.isError, result.text).toBe(false);
  };

  beforeAll(async () => {
    web = createServer((request, response) => {
      if (request.url === '/slow') {
        setTimeout(() => response.end(), 1500);
        return;
      }
      response.setHeader('content-type', 'text/html');
      response.end(readFileSync(join(fixturesPath, 'gemini.html')));
    });
    await new Promise<void>((done) => web.listen(0, '127.0.0.1', done));
    baseUrl = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
    const settings = { port: await freePort(), secret: randomBytes(32).toString('hex') };
    process.env.EXTENSION_PORT = String(settings.port);
    process.env.EXTENSION_SECRET = settings.secret;
    process.env.GEMINI_WEB_TEST_ORIGIN = baseUrl;
    mcp = await startMcpServer(['--browser-mode', 'attached']);
    ({ firefox } = await startFirefoxWithExtension(mcp.home, settings));
  });

  afterAll(async () => {
    await closeFirefox(firefox);
    await mcp?.close();
    await new Promise((done) => web.close(done));
    delete process.env.EXTENSION_PORT;
    delete process.env.EXTENSION_SECRET;
    delete process.env.GEMINI_WEB_TEST_ORIGIN;
  });

  beforeEach(async () => {
    const { text } = await mcp.callTool('list_pages');
    for (const [, index] of text.matchAll(/\[(\d+)\][^\n]*127\.0\.0\.1/g)) {
      await mcp.callTool('close_page', { pageIdx: Number(index) });
    }
  });

  it('opens a tab only when asked to', async () => {
    expect(await ask({ prompt: 'hi' })).toMatchObject({
      error_code: 'TAB_NOT_FOUND',
      prompt_sent: false,
    });
    expect(await status()).toMatchObject({ error_code: 'TAB_NOT_FOUND' });
    expect(await ask({ prompt: 'hi', open_if_missing: true })).toMatchObject({ status: 'ok' });
  });

  it('sends the exact prompt, and returns only the new answer once it is complete', async () => {
    await open('?history');
    const prompt = '第一行 "引號" <b>&amp;\n\n第三行 $HOME `code` \u{1F600}';
    const result = await ask({ prompt });
    expect(result).toMatchObject({
      status: 'ok',
      truncated: false,
      conversation_url: `${baseUrl}/app/abc123`,
      prompt_sent: true,
    });
    expect(result.text).toMatch(/^First part\n\nReply to: 第一行/);
    expect(result.elapsed_ms).toBeGreaterThan(3000);
    const [received] = (await inPage('received')) as string[];
    expect(received.replace(/\n+/g, '\n')).toBe(prompt.replace(/\n+/g, '\n'));
  });

  it('converts the answer to Markdown without the page controls', async () => {
    await open();
    const { text } = await ask({ prompt: 'RICH' });
    expect(text).toBe(
      [
        '## Title',
        'Some **bold** and [link](https://example.com/).',
        '1. one\n   - nested\n2. two',
        '```python\nif a:\n\n\n    b = "`x`"\n```',
        '| A | B |\n| --- | --- |\n| 1 | x\\|y |',
        'Euler $e^{i\\pi}$',
      ].join('\n\n')
    );
  });

  it('truncates long answers', async () => {
    await open();
    const result = await ask({ prompt: 'LONG', max_chars: 200 });
    expect(result.truncated).toBe(true);
    expect(result.text).toHaveLength(200);
  });

  it('continues the conversation by default, and starts a new one with new_chat', async () => {
    await open('?history');
    await ask({ prompt: 'LONG' });
    expect(await inPage('document.querySelectorAll("model-response").length')).toBe(2);
    await ask({ prompt: 'LONG', new_chat: true });
    expect(await inPage('document.querySelectorAll("model-response").length')).toBe(1);
  });

  it('stays on the same Google account in a new chat', async () => {
    await mcp.callTool('new_page', { url: `${baseUrl}/u/1/app/old?history` });
    const result = await ask({ prompt: 'LONG', new_chat: true });
    expect(result.conversation_url).toBe(`${baseUrl}/u/1/app/abc123`);
  });

  it('sends the question of a new chat only once the page has started', async () => {
    await mcp.callTool('new_page', { url: `${baseUrl}/u/2/app` });
    expect(await ask({ prompt: 'LONG', new_chat: true })).toMatchObject({ status: 'ok' });
  });

  it('sends nothing from a hidden window, unless it may bring it to the front', async () => {
    await open();
    const { contexts } = await firefox.sendBiDiCommand('browsingContext.getTree', {
      'moz:scope': 'chrome',
      maxDepth: 0,
    });
    await firefox.getBidi().callFunction(contexts[0].context, '() => window.minimize()', []);
    await expect.poll(async () => (await status()).page_visible).toBe(false);

    expect(await ask({ prompt: 'hello' })).toMatchObject({
      error_code: 'WINDOW_HIDDEN',
      prompt_sent: false,
    });
    expect(await inPage("document.querySelectorAll('model-response').length")).toBe(0);

    expect(await ask({ prompt: 'hello', show_window: true })).toMatchObject({ status: 'ok' });
    expect((await status()).page_visible).toBe(true);
  });

  it('reports the usage limit', async () => {
    await open();
    const result = await ask({ prompt: 'QUOTA' });
    expect(result).toMatchObject({ error_code: 'QUOTA_REACHED', prompt_sent: true });
    expect(result.message).toContain('resets at 5 PM');
    expect((await status()).quota_notice).toContain('reached your limit');
  });

  it('returns the partial answer on timeout, and does not interrupt it afterwards', async () => {
    await open();
    expect(await ask({ prompt: 'ENDLESS', timeout_sec: 3 })).toMatchObject({
      error_code: 'TIMEOUT',
      text: 'Partial answer',
      prompt_sent: true,
    });
    expect(await status()).toMatchObject({ busy: true });
    expect(await ask({ prompt: 'hi' })).toMatchObject({
      error_code: 'BUSY_LOCKED',
      prompt_sent: false,
    });
  });

  it('refuses a second call while one is running, without queueing it', async () => {
    await open();
    const first = ask({ prompt: 'first' });
    expect(await ask({ prompt: 'second' })).toMatchObject({ error_code: 'BUSY_LOCKED' });
    expect(await first).toMatchObject({ status: 'ok' });
    expect(await inPage('received.length')).toBe(1);
    expect(await ask({ prompt: 'LONG' })).toMatchObject({ status: 'ok' });
  });

  it('does not overwrite a draft of the user', async () => {
    await open();
    await inPage('void (document.querySelector("[contenteditable]").textContent = "my draft")');
    for (const new_chat of [false, true]) {
      expect(await ask({ prompt: 'hi', new_chat })).toMatchObject({ error_code: 'DRAFT_PRESENT' });
    }
    expect(await inPage('document.querySelector("[contenteditable]").textContent')).toBe(
      'my draft'
    );
  });

  it('reports a page which is signed out, changed or does not react', async () => {
    await open('?signedout');
    expect(await ask({ prompt: 'hi' })).toMatchObject({ error_code: 'LOGIN_REQUIRED' });
    expect(await status()).toMatchObject({ signed_in: false });
    await mcp.callTool('navigate_page', { url: `${baseUrl}/app?changed` });
    expect(await ask({ prompt: 'hi', timeout_sec: 2 })).toMatchObject({
      error_code: 'SELECTOR_MISMATCH',
      prompt_sent: false,
    });
    expect((await status()).recognized.composer).toBe(false);
    await mcp.callTool('navigate_page', { url: `${baseUrl}/app` });
    expect(await ask({ prompt: 'IGNORE' })).toMatchObject({
      error_code: 'SELECTOR_MISMATCH',
      prompt_sent: false,
    });
  });

  it('never types the question into another site', async () => {
    const other = baseUrl.replace('127.0.0.1', 'localhost');
    await open(`?redirect=${encodeURIComponent(`${other}/app`)}`);
    const result = await ask({ prompt: 'secret question', timeout_sec: 3 });
    expect(result).toMatchObject({ error_code: 'TAB_NOT_FOUND', prompt_sent: false });
    const { text } = await mcp.callTool('list_pages');
    const index = Number(/\[(\d+)\][^\n]*localhost/.exec(text)![1]);
    await mcp.callTool('select_page', { pageIdx: index });
    expect((await mcp.callTool('get_page_text')).text).not.toContain('secret question');
  });

  it('rejects invalid arguments before touching the page', async () => {
    for (const args of [
      { prompt: ' ' },
      { prompt: 'x'.repeat(30_001) },
      { prompt: 'hi', timeout_sec: 0 },
      { prompt: 'hi', max_chars: 1e9 },
    ]) {
      expect(await ask(args)).toMatchObject({ error_code: 'INVALID_ARGUMENT' });
    }
  });
});

describe('Gemini tools without the everyday Firefox', () => {
  it.each(['new', 'attached'] as const)('are refused in %s mode', async (mode) => {
    process.env.EXTENSION_PORT = String(await freePort());
    process.env.EXTENSION_SECRET = 'c'.repeat(64);
    const mcp = await startMcpServer(['--browser-mode', mode]);
    try {
      const { text } = await mcp.callTool('ask_gemini_web', { prompt: 'hi' });
      expect(JSON.parse(text)).toMatchObject({
        error_code: 'DRIVER_NOT_ATTACHED',
        prompt_sent: false,
      });
      const browser = await mcp.callTool('get_browser_status');
      expect(browser.text).toContain(`Current mode: ${mode}`);
      expect(browser.text).toContain('- new: not connected');
    } finally {
      await mcp.close();
      delete process.env.EXTENSION_PORT;
      delete process.env.EXTENSION_SECRET;
    }
  });
});
