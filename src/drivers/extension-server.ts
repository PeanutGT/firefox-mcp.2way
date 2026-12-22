/**
 * Local WebSocket endpoint for the companion extension.
 *
 * Both sides prove that they know the shared secret with an HMAC over two
 * nonces, so the secret never crosses the socket, and the extension never obeys
 * another local process which grabbed the port first:
 *
 *   server    -> { type: 'challenge', nonce }
 *   extension -> { type: 'auth', nonce, proof, instanceId }
 *   server    -> { type: 'ready', proof }
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { log, logDebug } from '../utils/logger.js';

const HOST = '127.0.0.1';
const EXTENSION_ORIGIN = /^moz-extension:\/\/[0-9a-f-]{36}$/i;
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
const MAX_AUTH_MESSAGE_CHARS = 2048;
export const MIN_SECRET_LENGTH = 16;

export const CLOSE_AUTH_FAILED = 4401;
export const CLOSE_REPLACED = 4409;

const NOT_CONNECTED_MESSAGE =
  'The Firefox extension is not connected. Check that Firefox is running, that the ' +
  '"Firefox MCP 2way" extension is loaded and enabled (about:debugging or about:addons), and ' +
  'that its options page shows the same port and secret as EXTENSION_PORT and EXTENSION_SECRET. ' +
  'The server did not fall back to another browser mode.';

export interface ExtensionServerOptions {
  port: number;
  secret: string;
  authTimeoutMs?: number;
  /** Drop a connection which stays silent for this long. The extension pings every 15 s. */
  silenceTimeoutMs?: number;
  /** How long to wait for the extension to (re)connect after the server starts or loses it. */
  connectGraceMs?: number;
}

interface PendingRequest {
  socket: WebSocket;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

type Message = Record<string, unknown>;

function parseMessage(data: RawData): Message | null {
  try {
    const value: unknown = JSON.parse((data as Buffer).toString('utf8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Message)
      : null;
  } catch {
    return null;
  }
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class ExtensionServer {
  private server: WebSocketServer | null = null;
  private starting: Promise<void> | null = null;
  private active: WebSocket | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly connectionWaiters = new Set<() => void>();
  /** Start of the period during which the extension is expected to connect. */
  private awaitingSince = 0;

  /** Called with an id which changes when Firefox restarts, as tab ids are then reused. */
  onConnection: (instanceId: string) => void = () => {};

  constructor(private readonly options: ExtensionServerOptions) {}

  get port(): number {
    return (this.server?.address() as AddressInfo | null)?.port ?? this.options.port;
  }

  isListening(): boolean {
    return this.server !== null;
  }

  isConnected(): boolean {
    return this.active !== null;
  }

  /** Start listening. Does nothing if the server is already listening. */
  async start(): Promise<void> {
    if (this.server) {
      return;
    }
    this.starting ??= this.listen().finally(() => {
      this.starting = null;
    });
    await this.starting;
  }

  /** Wait for an authenticated extension, or throw an error explaining what to check. */
  async waitForConnection(): Promise<void> {
    if (this.active) {
      return;
    }
    const remaining = this.awaitingSince + (this.options.connectGraceMs ?? 8000) - Date.now();
    if (remaining > 0) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.connectionWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, remaining);
        this.connectionWaiters.add(done);
      });
    }
    if (!this.active) {
      throw new Error(NOT_CONNECTED_MESSAGE);
    }
  }

  async request(method: string, params: Message, timeoutMs: number): Promise<unknown> {
    const socket = this.active;
    if (!socket) {
      throw new Error(NOT_CONNECTED_MESSAGE);
    }
    const id = randomUUID();
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `The extension did not answer "${method}" within ${timeoutMs} ms. The action may still ` +
              'complete. An open dialog (alert, confirm) or a busy page can cause this.'
          )
        );
      }, timeoutMs);
      this.pending.set(id, { socket, resolve, reject, timer });
      socket.send(JSON.stringify({ type: 'request', id, method, params }), (error) => {
        if (error) {
          this.settle(id, socket)?.reject(
            new Error(`Could not send "${method}" to the extension: ${error.message}`)
          );
        }
      });
    });
  }

  async close(): Promise<void> {
    await this.starting?.catch(() => {});
    const server = this.server;
    this.server = null;
    if (!server) {
      return;
    }
    for (const client of server.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    this.connectionWaiters.forEach((done) => done());
  }

  private async listen(): Promise<void> {
    const server = new WebSocketServer({
      host: HOST,
      port: this.options.port,
      maxPayload: MAX_PAYLOAD_BYTES,
      perMessageDeflate: false,
      verifyClient: ({ origin, req }: { origin: string; req: { headers: { host?: string } } }) => {
        const allowed =
          EXTENSION_ORIGIN.test(origin ?? '') && req.headers.host === `${HOST}:${this.port}`;
        if (!allowed) {
          log('Rejected a WebSocket connection which does not come from a Firefox extension');
        }
        return allowed;
      },
    });
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', (error: NodeJS.ErrnoException) =>
        reject(
          error.code === 'EADDRINUSE'
            ? new Error(
                `Port ${this.options.port} on ${HOST} is already in use, probably by another MCP ` +
                  'client running this server. Close it, or set another EXTENSION_PORT here and in ' +
                  'the options page of the extension.'
              )
            : error
        )
      );
    });
    server.on('error', (error) => log(`Extension server error: ${error.message}`));
    server.on('connection', (socket) => this.authenticate(socket));
    this.server = server;
    this.awaitingSince = Date.now();
    log(`Waiting for the Firefox extension on ws://${HOST}:${this.port}`);
  }

  private authenticate(socket: WebSocket): void {
    const serverNonce = randomBytes(32).toString('hex');
    const reject = (reason: string) => {
      clearTimeout(timer);
      log(`Rejected an extension connection: ${reason}`);
      socket.close(CLOSE_AUTH_FAILED, 'authentication failed');
      // The closing handshake relies on the peer, which is not trusted to finish it.
      setTimeout(() => socket.terminate(), 1000).unref();
    };
    const timer = setTimeout(() => reject('timed out'), this.options.authTimeoutMs ?? 5000);

    socket.on('error', (error) => logDebug(`Extension socket error: ${error.message}`));
    socket.once('close', () => clearTimeout(timer));
    socket.once('message', (data) => {
      const message = (data as Buffer).length <= MAX_AUTH_MESSAGE_CHARS ? parseMessage(data) : null;
      const { type, nonce, proof, instanceId } = message ?? {};
      if (
        type !== 'auth' ||
        typeof nonce !== 'string' ||
        nonce.length < 32 ||
        typeof proof !== 'string' ||
        typeof instanceId !== 'string' ||
        !safeEqual(proof, this.proof('extension', serverNonce, nonce))
      ) {
        reject('wrong secret or malformed handshake');
        return;
      }
      clearTimeout(timer);
      this.accept(socket, instanceId);
      socket.send(
        JSON.stringify({ type: 'ready', proof: this.proof('server', serverNonce, nonce) })
      );
      this.connectionWaiters.forEach((done) => done());
    });
    socket.send(JSON.stringify({ type: 'challenge', nonce: serverNonce }));
  }

  private proof(role: 'extension' | 'server', serverNonce: string, clientNonce: string): string {
    return createHmac('sha256', this.options.secret)
      .update(`${role}:${serverNonce}:${clientNonce}`)
      .digest('hex');
  }

  private accept(socket: WebSocket, instanceId: string): void {
    const previous = this.active;
    this.active = socket;
    if (previous) {
      this.rejectPending(previous, 'The extension reconnected before answering');
      previous.close(CLOSE_REPLACED, 'replaced by a newer connection');
    }

    const silence = setTimeout(() => {
      log('The Firefox extension stopped responding');
      socket.terminate();
    }, this.options.silenceTimeoutMs ?? 45_000);

    socket.on('message', (data) => {
      silence.refresh();
      this.handleMessage(socket, parseMessage(data));
    });
    socket.once('close', () => {
      clearTimeout(silence);
      this.rejectPending(socket, 'The extension disconnected before answering');
      if (this.active === socket) {
        this.active = null;
        this.awaitingSince = Date.now();
        log('Firefox extension disconnected');
      }
    });
    log('Firefox extension connected');
    this.onConnection(instanceId);
  }

  private handleMessage(socket: WebSocket, message: Message | null): void {
    if (message?.type === 'ping') {
      socket.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    if (message?.type !== 'response' || typeof message.id !== 'string') {
      logDebug('Ignored a malformed message from the extension');
      return;
    }
    const request = this.settle(message.id, socket);
    if (!request) {
      logDebug('Ignored an answer to an unknown or timed out request');
    } else if (message.ok === true) {
      request.resolve(message.result);
    } else {
      request.reject(
        new Error(typeof message.error === 'string' ? message.error : 'Unknown extension error')
      );
    }
  }

  private settle(id: string, socket: WebSocket): PendingRequest | null {
    const request = this.pending.get(id);
    if (request?.socket !== socket) {
      return null;
    }
    clearTimeout(request.timer);
    this.pending.delete(id);
    return request;
  }

  private rejectPending(socket: WebSocket, reason: string): void {
    for (const [id, request] of this.pending) {
      if (request.socket === socket) {
        this.settle(id, socket)?.reject(new Error(`${reason}. The action may still complete.`));
      }
    }
  }
}
