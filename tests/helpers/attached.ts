/**
 * Helpers for attached mode: a Firefox with the extension of extension/ loaded
 * and paired with an MCP server.
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { zipSync } from 'fflate';
import type { FirefoxClient } from '@/firefox/index.js';
import { createTestFirefox, fixturesPath, waitFor } from './firefox.js';

const extensionDir = resolve(fixturesPath, '../../extension');

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

/** @param dir Folder for the packed extension. Firefox locks the file while it runs. */
export async function startFirefoxWithExtension(
  dir: string,
  settings: { port: number; secret: string }
): Promise<{ firefox: FirefoxClient; optionsUrl: string }> {
  const firefox = await createTestFirefox({ env: { MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });
  const files = readdirSync(extensionDir);
  const xpi = join(dir, 'extension.xpi');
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
  const optionsUrl = `moz-extension://${String(host)}/options.html`;
  await firefox.navigate(optionsUrl);
  await waitFor(async () => (await firefox.evaluate('document.readyState')) === 'complete');
  // The extension saves a random secret on its first run, which would overwrite this one.
  await waitFor(async () =>
    Boolean(await firefox.evaluate("browser.storage.local.get('secret').then((s) => s.secret)"))
  );
  await firefox.evaluate(`browser.storage.local.set(${JSON.stringify(settings)})`);
  return { firefox, optionsUrl };
}
