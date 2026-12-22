/**
 * A Firefox which dies while the BiDi connection opens cannot be produced on
 * demand, so this uses a port without a listener.
 */

import { createServer, type AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import type { WebDriver } from 'selenium-webdriver';
import WebSocket from 'ws';
import { BiDiFacade } from '@/firefox/bidi.js';

it('fails the command when Firefox refuses the BiDi connection', async () => {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));

  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  const bidi = new BiDiFacade({ getBidi: async () => ({ socket }) } as unknown as WebDriver);

  await expect(bidi.sendCommand('session.status')).rejects.toThrow(
    'Could not connect to Firefox: connect ECONNREFUSED'
  );
});
