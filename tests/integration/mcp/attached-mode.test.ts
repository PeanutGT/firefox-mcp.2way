/**
 * Integration tests for attached mode: a real Firefox with the extension of
 * extension/ loaded, controlled by the MCP server through the extension only.
 */

import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { zipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FirefoxClient } from '@/firefox/index.js';
import { closeFirefox, createTestFirefox, fixturesPath, waitFor } from '../../helpers/firefox.js';
import { startMcpServer, type McpTestServer } from '../../helpers/mcp.js';

const extensionDir = resolve(fixturesPath, '../../extension');

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

describe('attached mode', () => {
  let web: Server;
  let baseUrl: string;
  let firefox: FirefoxClient;
  let mcp: McpTestServer;
  let optionsUrl: string;
  const secret = randomBytes(32).toString('hex');

  const text = async (...args: Parameters<McpTestServer['callTool']>) => {
    const result = await mcp.callTool(...args);
    expect(result.isError, result.text).toBe(false);
    return result.text;
  };
  const uidOf = (snapshot: string, label: string) => {
    const uid = new RegExp(`\\[(\\d+)\\] <[^>]+> ${label}`).exec(snapshot)?.[1];
    expect(uid, `${label} in ${snapshot}`).toBeTruthy();
    return uid!;
  };
  const openFixture = async () => {
    await text('new_page', { url: `${baseUrl}/attached.html` });
    return await text('take_snapshot');
  };

  beforeAll(async () => {
    web = createServer((request, response) => {
      const { url } = request;
      if (url === '/download') {
        response.setHeader('content-disposition', 'attachment; filename="file.bin"');
      }
      response.setHeader('content-type', url === '/download' ? 'application/x-test' : 'text/html');
      const body =
        url === '/attached.html'
          ? readFileSync(join(fixturesPath, 'attached.html'))
          : '<title>Other page</title><button>Only button</button>';
      setTimeout(
        () => response.end(body),
        url === '/slow.html' ? 5000 : url === '/other.html' ? 500 : 0
      );
    });
    await new Promise<void>((done) => web.listen(0, '127.0.0.1', done));
    baseUrl = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;

    const port = await freePort();
    process.env.EXTENSION_PORT = String(port);
    process.env.EXTENSION_SECRET = secret;
    process.env.EXTENSION_BLOCKED_DOMAINS = 'localhost';
    mcp = await startMcpServer(['--browser-mode', 'attached']);

    firefox = await createTestFirefox({ env: { MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });
    const files = readdirSync(extensionDir);
    const xpi = join(mcp.home, 'extension.xpi');
    writeFileSync(
      xpi,
      zipSync(Object.fromEntries(files.map((f) => [f, readFileSync(join(extensionDir, f))])))
    );
    const { extension } = await firefox.sendBiDiCommand('webExtension.install', {
      extensionData: { type: 'archivePath', path: xpi },
    });
    const { contexts } = await firefox.sendBiDiCommand('browsingContext.getTree', {
      'moz:scope': 'chrome',
      maxDepth: 0,
    });
    const host = await firefox
      .getBidi()
      .callFunction(
        contexts[0].context,
        '(id) => WebExtensionPolicy.getByID(id).mozExtensionHostname',
        [{ type: 'string', value: extension }]
      );
    optionsUrl = `moz-extension://${String(host)}/options.html`;
    await firefox.navigate(optionsUrl);
    await waitFor(async () => (await firefox.evaluate('document.readyState')) === 'complete');
    // The extension saves a random secret on its first run, which would overwrite this one.
    await waitFor(async () =>
      Boolean(await firefox.evaluate("browser.storage.local.get('secret').then((s) => s.secret)"))
    );
    await firefox.evaluate(
      `browser.storage.local.set({ port: ${port}, secret: ${JSON.stringify(secret)} })`
    );
  });

  afterAll(async () => {
    // Firefox first: it locks the extension file, which is in the home folder of the server.
    await closeFirefox(firefox);
    await mcp?.close();
    await new Promise((done) => web.close(done));
    delete process.env.EXTENSION_PORT;
    delete process.env.EXTENSION_SECRET;
    delete process.env.EXTENSION_BLOCKED_DOMAINS;
  });

  it('connects, and shows it in the status and on the options page', async () => {
    const status = await text('get_browser_status');
    expect(status).toContain('Current mode: attached');
    expect(status).toContain('- attached: connected');
    expect(status).toContain('- new: not connected');
    await waitFor(
      async () =>
        (await firefox.evaluate('document.body.innerText')) !== '' &&
        String(await firefox.evaluate('document.getElementById("status").textContent')) === '已連線'
    );
  });

  it('snapshots visible interactive elements without leaking secrets', async () => {
    const snapshot = await openFixture();
    expect(snapshot).toMatch(/\[\d+\] <button> Log in/);
    expect(snapshot).toMatch(/\[\d+\] <a> Other page href=/);
    expect(snapshot).toMatch(/\[\d+\] <div role=button> Custom button/);
    expect(snapshot).toMatch(/<select> Country value="Taiwan" options=\[Taiwan \| Japan\]/);
    expect(snapshot).toMatch(/<input:password> Password value=\[redacted\]/);
    expect(snapshot).toContain('Shadow button');
    expect(snapshot).toContain('Frame button');
    expect(snapshot).toContain('Disabled button disabled');
    expect(snapshot).toContain('Attached heading');
    expect(snapshot).not.toContain('Hidden button');
    expect(snapshot).not.toContain('hunter2');
    expect(snapshot).not.toContain('4111');
    expect(await text('get_page_text')).not.toContain('hunter2');

    // As a "show password" button does.
    await firefox.selectTab((await tabIndex('attached.html')) ?? 0);
    await firefox.evaluate('void (document.getElementById("pw").type = "text")');
    expect(await text('take_snapshot')).not.toContain('hunter2');
  });

  async function tabIndex(urlPart: string) {
    await firefox.refreshTabs();
    const index = firefox.getTabs().findIndex((tab) => tab.url.includes(urlPart));
    return index === -1 ? null : index;
  }

  it('clicks and fills, with the events frameworks rely on', async () => {
    const snapshot = await openFixture();
    await text('click_by_uid', { uid: uidOf(snapshot, 'Log in') });
    await text('click_by_uid', { uid: uidOf(snapshot, 'Log in'), dblClick: true });
    await text('click_by_uid', { uid: uidOf(snapshot, 'Frame button') });
    await text('click_by_uid', { uid: uidOf(snapshot, 'Custom button') });
    await text('wait_for', { text: 'custom click' });
    await text('fill_form_by_uid', {
      elements: [
        { uid: uidOf(snapshot, 'Search'), value: 'hello 世界' },
        { uid: uidOf(snapshot, 'Country'), value: 'Japan' },
        { uid: uidOf(snapshot, 'Editor'), value: 'new text' },
      ],
    });
    const page = await text('get_page_text');
    expect(page.match(/login click/g)).toHaveLength(3);
    expect(page).toContain('login dblclick');
    expect(page).toContain('frame click');
    expect(page).toContain('controlled input: hello 世界\nsearch change');
    expect(page).toContain('country change: jp');
    expect(page).toContain('editor input: new text');

    const disabled = await mcp.callTool('click_by_uid', {
      uid: uidOf(snapshot, 'Disabled button'),
    });
    expect(disabled).toMatchObject({ isError: true });
    expect(disabled.text).toContain('is disabled');
  });

  it('refuses the UIDs of the previous document', async () => {
    const uid = uidOf(await openFixture(), 'Other page');
    await text('navigate_page', { url: `${baseUrl}/other.html` });
    const stale = await mcp.callTool('click_by_uid', { uid });
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain('stale/invalid. Call take_snapshot first');
  });

  it('navigates by click, history and waits', async () => {
    await openFixture();
    // Repeated, as commands sent while the tab changes pages fail only now and then.
    for (let i = 0; i < 10; i++) {
      const snapshot = await text('take_snapshot');
      await text('click_by_uid', { uid: uidOf(snapshot, 'Other page') });
      expect(await text('get_page_text')).toContain('Only button');
      await text('navigate_history', { direction: 'back' });
      expect(await text('take_snapshot')).toContain('Attached heading');
    }
    const missing = await mcp.callTool('wait_for', { selector: '#nope', timeout: 300 });
    expect(missing.text).toContain('did not appear after 300 ms');
  });

  it('captures the viewport, the whole page and an element', async () => {
    const snapshot = await openFixture();
    const heightOf = async (args: { fullPage?: boolean; uid?: string }, name: string) => {
      const saveTo = join(mcp.home, '.firefox-mcp', 'output', name);
      const saved = args.uid
        ? await text('screenshot_by_uid', { uid: args.uid, saveTo })
        : await text('screenshot_page', { ...args, saveTo });
      expect(saved).toContain('Screenshot saved');
      return readFileSync(saveTo).readUInt32BE(20);
    };
    const viewport = await heightOf({}, 'viewport.png');
    expect(viewport).toBeGreaterThan(100);
    expect(await heightOf({ fullPage: true }, 'full.png')).toBeGreaterThanOrEqual(3000);
    expect(await heightOf({ uid: uidOf(snapshot, 'Log in') }, 'element.png')).toBeLessThan(100);
  });

  it('keeps acting on the selected tab, and never moves to another one when it closes', async () => {
    await openFixture();
    const opened = await text('new_page', { url: `${baseUrl}/closing.html` });
    const pageIdx = Number(/new page \[(\d+)\]/.exec(opened)![1]);
    await firefox.selectTab((await tabIndex('attached.html'))!);
    expect(await text('take_snapshot')).toContain('Only button');
    expect(await text('list_pages')).toContain(`>[${pageIdx}] Other page`);

    await firefox.closeTab((await tabIndex('closing.html'))!);
    const closed = await mcp.callTool('take_snapshot');
    expect(closed.isError).toBe(true);
    expect(closed.text).toMatch(/closed|No page selected/);
    expect(await text('list_pages')).toContain('selected: none');
    await text('select_page', { url: 'attached.html' });
    expect(await text('take_snapshot')).toContain('Attached heading');
  });

  it('reports pages which cannot be loaded or accessed', async () => {
    const refused = await mcp.callTool('new_page', { url: 'http://127.0.0.1:1/' });
    expect(refused.isError).toBe(true);
    const privileged = await mcp.callTool('new_page', { url: 'about:config' });
    expect(privileged.isError).toBe(true);
    expect(await text('list_pages')).not.toContain('about:config');
  });

  it('opens links which target a new tab', async () => {
    const snapshot = await openFixture();
    await text('click_by_uid', { uid: uidOf(snapshot, 'New tab link') });
    await waitFor(async () => (await text('list_pages')).includes('popup.html'));
    expect(await text('take_snapshot')).toContain('Attached heading');
  });

  it('returns when a link downloads a file instead of opening a page', async () => {
    await openFixture();
    await text('navigate_page', { url: `${baseUrl}/download` });
    expect(await text('take_snapshot')).toContain('Attached heading');
  });

  it('waits for a slow page', async () => {
    await text('new_page', { url: `${baseUrl}/slow.html` });
    expect(await text('take_snapshot')).toContain('Only button');
  });

  it('blocks actions on blocked domains', async () => {
    const result = await mcp.callTool('new_page', { url: 'http://localhost/' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('EXTENSION_BLOCKED_DOMAINS');
  });

  it('refuses tools of the other mode, without starting another Firefox', async () => {
    const result = await mcp.callTool('evaluate_script', { function: '() => 1' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('switch_browser_mode');
    expect(await text('get_browser_status')).toContain('- new: not connected');
  });

  it('survives the suspension of idle background pages', async () => {
    await new Promise((done) => setTimeout(done, 40_000));
    expect(await text('list_pages')).toContain('pages');
  }, 60_000);

  it('disconnects when the secret changes, and reconnects once it is right', async () => {
    await firefox.navigate(optionsUrl);
    await waitFor(async () => String(await firefox.evaluate('location.href')) === optionsUrl);
    const setSecret = (value: string) =>
      firefox.evaluate(`browser.storage.local.set({ secret: ${JSON.stringify(value)} })`);
    await setSecret('b'.repeat(64));
    await waitFor(async () =>
      String(await firefox.evaluate('document.getElementById("status").textContent')).includes(
        '金鑰不符'
      )
    );
    await setSecret(secret);
    expect(await text('list_pages')).toContain('pages');
  });

  it('switches to the separate Firefox and back', async () => {
    expect(await text('switch_browser_mode', { mode: 'new' })).toContain('Current mode: new');
    expect(await text('list_pages')).toContain('1 pages');
    expect(await text('evaluate_script', { function: '() => 1 + 1' })).toContain('2');
    expect(await text('switch_browser_mode', { mode: 'attached' })).toContain(
      'Current mode: attached'
    );
    expect(await text('list_pages')).toContain('attached.html');
  });
});

describe('attached mode without the extension', () => {
  it('reports the failure and stays in the current mode', async () => {
    process.env.EXTENSION_PORT = String(await freePort());
    process.env.EXTENSION_SECRET = 'c'.repeat(64);
    const mcp = await startMcpServer(['--browser-mode', 'attached']);
    try {
      const listed = await mcp.callTool('list_pages');
      expect(listed.isError).toBe(true);
      expect(listed.text).toContain('extension is not connected');
      const status = await mcp.callTool('get_browser_status');
      expect(status.text).toContain('Current mode: attached');
      expect(status.text).toContain('- new: not connected');
    } finally {
      await mcp.close();
      delete process.env.EXTENSION_PORT;
      delete process.env.EXTENSION_SECRET;
    }
  });
});
