/**
 * Tests ExtensionServer against real sockets. A fake extension plays the other
 * side, to produce handshakes and failures a real one never does.
 */

import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  CLOSE_AUTH_FAILED,
  CLOSE_REPLACED,
  ExtensionServer,
  type ExtensionServerOptions,
} from '@/drivers/extension-server.js';

const SECRET = 'a-test-secret-of-sufficient-length';
const ORIGIN = 'moz-extension://01234567-89ab-cdef-0123-456789abcdef';
const CLIENT_NONCE = 'c'.repeat(64);

const servers: ExtensionServer[] = [];
const sockets: WebSocket[] = [];

async function startServer(options: Partial<ExtensionServerOptions> = {}) {
  const server = new ExtensionServer({
    port: 0,
    secret: SECRET,
    connectGraceMs: 200,
    ...options,
  });
  servers.push(server);
  await server.start();
  return server;
}

function open(server: ExtensionServer, origin: string | undefined = ORIGIN, headers = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}`, { origin, headers });
  sockets.push(socket);
  return socket;
}

function nextMessage(socket: WebSocket): Promise<any> {
  return new Promise((resolve, reject) => {
    socket.once('message', (data) => resolve(JSON.parse((data as Buffer).toString())));
    socket.once('error', reject);
    socket.once('close', (code) => reject(new Error(`closed ${code}`)));
  });
}

function closeCode(socket: WebSocket): Promise<number> {
  return new Promise((resolve) => socket.once('close', resolve));
}

function prove(role: string, secret: string, serverNonce: string) {
  return createHmac('sha256', secret)
    .update(`${role}:${serverNonce}:${CLIENT_NONCE}`)
    .digest('hex');
}

async function connect(server: ExtensionServer, secret = SECRET) {
  const socket = open(server);
  const { nonce } = await nextMessage(socket);
  const proof = prove('extension', secret, nonce);
  socket.send(JSON.stringify({ type: 'auth', nonce: CLIENT_NONCE, proof, instanceId: 'one' }));
  return { socket, nonce };
}

async function connectReady(server: ExtensionServer) {
  const { socket } = await connect(server);
  await nextMessage(socket);
  return socket;
}

afterEach(async () => {
  sockets.splice(0).forEach((socket) => socket.terminate());
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('ExtensionServer', () => {
  it('accepts the right secret, and proves that it knows it too', async () => {
    const server = await startServer();
    const { socket, nonce } = await connect(server);
    expect(await nextMessage(socket)).toEqual({
      type: 'ready',
      proof: prove('server', SECRET, nonce),
    });
    await server.waitForConnection();
  });

  it('disconnects a wrong secret', async () => {
    const server = await startServer();
    const { socket } = await connect(server, 'another-secret-of-sufficient-length');
    expect(await closeCode(socket)).toBe(CLOSE_AUTH_FAILED);
    expect(server.isConnected()).toBe(false);
  });

  it('disconnects a request sent without authentication', async () => {
    const server = await startServer();
    const socket = open(server);
    await nextMessage(socket);
    socket.send(JSON.stringify({ type: 'response', id: 'x', ok: true }));
    expect(await closeCode(socket)).toBe(CLOSE_AUTH_FAILED);
  });

  it('disconnects a client which never authenticates', async () => {
    const server = await startServer({ authTimeoutMs: 50 });
    expect(await closeCode(open(server))).toBe(CLOSE_AUTH_FAILED);
  });

  it.each([
    ['a website', 'https://example.com', {}],
    ['a client without origin', undefined, { origin: undefined }],
    ['a rebound host name', ORIGIN, { host: 'evil.example:80' }],
  ])('refuses the upgrade for %s', async (_name, origin, headers) => {
    const server = await startServer();
    const url = `ws://127.0.0.1:${server.port}`;
    const socket = new WebSocket(url, origin ? { origin, headers } : {});
    sockets.push(socket);
    await expect(nextMessage(socket)).rejects.toThrow('401');
  });

  it('matches concurrent answers which arrive out of order', async () => {
    const server = await startServer();
    const socket = await connectReady(server);
    const received: any[] = [];
    socket.on('message', (data) => {
      received.push(JSON.parse((data as Buffer).toString()));
      if (received.length === 3) {
        for (const { id, params } of received.reverse()) {
          socket.send(JSON.stringify({ type: 'response', id, ok: true, result: params.n * 10 }));
        }
      }
    });
    const answers = [1, 2, 3].map((n) => server.request('echo', { n }, 1000));
    expect(await Promise.all(answers)).toEqual([10, 20, 30]);
  });

  it('reports errors of the extension', async () => {
    const server = await startServer();
    const socket = await connectReady(server);
    const answer = server.request('click', {}, 1000);
    const { id } = await nextMessage(socket);
    socket.send(JSON.stringify({ type: 'response', id, ok: false, error: 'UID 3 is stale' }));
    await expect(answer).rejects.toThrow('UID 3 is stale');
  });

  it('times out, and survives the late answer and malformed messages', async () => {
    const server = await startServer();
    const socket = await connectReady(server);
    const request = nextMessage(socket);
    await expect(server.request('click', {}, 50)).rejects.toThrow('did not answer "click"');
    const { id } = await request;
    socket.send(JSON.stringify({ type: 'response', id, ok: true }));
    socket.send('not json');
    socket.send('null');
    socket.send(JSON.stringify({ type: 'ping' }));
    expect(await nextMessage(socket)).toEqual({ type: 'pong' });
  });

  it('rejects pending requests at once when the extension disconnects', async () => {
    const server = await startServer();
    const socket = await connectReady(server);
    const answer = server.request('click', {}, 10_000);
    socket.terminate();
    await expect(answer).rejects.toThrow('disconnected before answering');
    await expect(server.waitForConnection()).rejects.toThrow('extension is not connected');
  });

  it('keeps the newest connection when the extension reconnects', async () => {
    const server = await startServer();
    const first = await connectReady(server);
    const closed = closeCode(first);
    const second = await connectReady(server);
    expect(await closed).toBe(CLOSE_REPLACED);
    const answer = server.request('ping', {}, 1000);
    const { id } = await nextMessage(second);
    second.send(JSON.stringify({ type: 'response', id, ok: true, result: 'second' }));
    expect(await answer).toBe('second');
  });

  it('drops a silent connection', async () => {
    const server = await startServer({ silenceTimeoutMs: 50 });
    const socket = await connectReady(server);
    await closeCode(socket);
    await expect.poll(() => server.isConnected()).toBe(false);
  });

  it('waits for an extension which connects shortly after the start', async () => {
    const server = await startServer({ connectGraceMs: 5000 });
    const ready = server.waitForConnection();
    await connectReady(server);
    await ready;
  });

  it('explains a port conflict, and can start once the port is free', async () => {
    const first = await startServer();
    const second = new ExtensionServer({ port: first.port, secret: SECRET });
    servers.push(second);
    await expect(second.start()).rejects.toThrow('already in use');
    await first.close();
    await second.start();
    expect(second.isListening()).toBe(true);
  });
});
