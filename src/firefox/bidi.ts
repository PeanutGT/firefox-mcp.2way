import EventEmitter from 'node:events';
import { WebDriver } from 'selenium-webdriver';
import type {
  BrowsingContext,
  Commands,
  Event,
  EmptyParams,
  EmptyResult,
  Network,
  Script,
  Session,
} from 'webdriver-bidi-protocol';
import { logDebug } from '../utils/logger.js';
import { BiDiTimeoutError, RestrictedSessionError } from '../utils/errors.js';
import { remoteValueToNative } from '../utils/remote-value.js';

// Firefox-specific events
type DebuggingPausedEvent = {
  method: 'moz:debugging.paused';
  params: { context: BrowsingContext.BrowsingContext; url: string; line: number; column: number };
};
type DebuggingResumedEvent = {
  method: 'moz:debugging.resumed';
  params: { context: BrowsingContext.BrowsingContext };
};
type FirefoxEvent = Event | DebuggingPausedEvent | DebuggingResumedEvent;
type FirefoxEventMap = {
  [M in FirefoxEvent['method']]: [Extract<FirefoxEvent, { method: M }>['params']];
};
type FirefoxEventName = keyof FirefoxEventMap;

/**
 * A non-hidden WebExtension as returned by webExtension.moz:listExtensions.
 * policy and sourceURL are only present when the Remote Agent has system access.
 */
export type FirefoxExtension = {
  id: string;
  name: string;
  version: string;
  manifestVersion: number;
  isActive: boolean;
  isSystem: boolean;
  hidden: boolean;
  temporarilyInstalled: boolean;
  sourceURL?: string | null;
  policy?: {
    uuid: string;
    baseURL: string;
    extensionURL: string;
    backgroundScripts: string[];
  } | null;
};

export type FirefoxCommands = Commands & {
  // Firefox-specific extensions to standard commands
  'browsingContext.getTree': {
    params: { 'moz:scope'?: string };
  };
  'webExtension.install': {
    params: { 'moz:permanent'?: boolean };
  };
  'webExtension.moz:listExtensions': {
    params: EmptyParams;
    returnType: { extensions: FirefoxExtension[] };
  };
  // Firefox-specific commands
  'moz:debugging.setDebuggerEnabled': {
    params: { enabled: boolean };
    returnType: EmptyResult;
  };
  'moz:debugging.setBreakpoint': {
    params: { location: { url: string; line: number } };
    returnType: { breakpoint: string };
  };
  'moz:debugging.removeBreakpoint': {
    params: { breakpoint: string };
    returnType: EmptyResult;
  };
  'moz:debugging.resume': {
    params: { context: BrowsingContext.BrowsingContext };
    returnType: EmptyResult;
  };
  'moz:debugging.listScripts': {
    params: { context: BrowsingContext.BrowsingContext };
    returnType: { scripts: string[] };
  };
  'moz:debugging.getScriptSource': {
    params: { context: BrowsingContext.BrowsingContext; scriptUrl: string };
    returnType: { source: string };
  };
  'moz:profiler.start': {
    params: EmptyParams;
    returnType: { active: boolean };
  };
  'moz:profiler.stop': {
    params: { discard?: boolean };
    returnType: { path?: string };
  };
  'moz:profiler.isActive': {
    params: EmptyParams;
    returnType: { active: boolean };
  };
};

// webdriver-bidi-protocol uses ambient const enums AND we're using vitest
// which implies typescript's isolatedModules is true, meaning that
// these enums are not available at runtime, so we create these helpers
// for easier access to the correctly typed values
export const ReadinessState = {
  None: 'none' as BrowsingContext.ReadinessState,
  Interactive: 'interactive' as BrowsingContext.ReadinessState,
  Complete: 'complete' as BrowsingContext.ReadinessState,
} as const satisfies Record<
  keyof typeof BrowsingContext.ReadinessState,
  BrowsingContext.ReadinessState
>;

export const CreateType = {
  Tab: 'tab' as BrowsingContext.CreateType,
  Window: 'window' as BrowsingContext.CreateType,
} as const satisfies Record<keyof typeof BrowsingContext.CreateType, BrowsingContext.CreateType>;

export const DataType = {
  Request: 'request' as Network.DataType,
  Response: 'response' as Network.DataType,
} as const satisfies Record<keyof typeof Network.DataType, Network.DataType>;

export class BiDiFacade extends EventEmitter<FirefoxEventMap> {
  private listening = false;
  private nextCommandId = 1;
  private userContext: string | null = null;

  constructor(private readonly driver: WebDriver) {
    super();
  }

  /**
   * Restrict the facade to the user context of the session, if Firefox enforces
   * the restriction. The user context alone is not enough: the restriction also
   * depends on a Firefox pref. A restricted session rejects browser.getUserContexts.
   */
  async detectRestrictedUserContext(userContext: string): Promise<void> {
    try {
      await this.sendCommand('browser.getUserContexts', {});
    } catch (error) {
      if (error instanceof RestrictedSessionError) {
        this.userContext = userContext;
      } else {
        logDebug('Unable to check if the session is restricted', error);
      }
    }
  }

  /**
   * User context the session is restricted to, or null for an unrestricted session.
   */
  getRestrictedUserContext(): string | null {
    return this.userContext;
  }

  /**
   * Subscribe to events, and return the subscription id.
   * A restricted session only accepts subscriptions to its user context, and
   * these can only be removed by subscription id, not by event names.
   */
  async subscribe(
    events: FirefoxEventName | [FirefoxEventName, ...FirefoxEventName[]]
  ): Promise<Session.Subscription> {
    const bidi = await this.driver.getBidi();
    if (!this.listening) {
      this.listenForEvents(bidi.socket);
      this.listening = true;
    }
    const result = await this.sendCommand('session.subscribe', {
      events: typeof events === 'string' ? [events] : events,
      ...(this.userContext ? { userContexts: [this.userContext] } : {}),
    });
    return result.subscription;
  }

  async sendCommand<T extends keyof FirefoxCommands>(
    method: T,
    params: FirefoxCommands[T]['params'] = {},
    { timeout = 10000 }: { timeout?: number } = {}
  ): Promise<FirefoxCommands[T]['returnType']> {
    const bidi = await this.driver.getBidi();
    // bidi.socket is a Node.js `ws` WebSocket (EventEmitter-style), but typed as browser WebSocket
    const ws = bidi.socket as any;

    // Wait for WebSocket to be ready before sending
    await this.waitForWebSocketOpen(ws);

    const id = this.nextCommandId++;

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        ws.off('message', messageHandler);
        reject(new BiDiTimeoutError(method));
      }, timeout);

      const messageHandler = (data: any) => {
        try {
          const payload = JSON.parse(data.toString());
          if (payload.id === id) {
            clearTimeout(timeoutId);
            ws.off('message', messageHandler);
            // Only rewrite the error for commands which are not available at all
            // in a restricted session. Firefox uses the same error for privileged
            // pages, and for allowed commands with missing user context parameters.
            if (
              payload.error === 'unsupported operation' &&
              payload.message?.startsWith(`${method} is not supported in a session restricted`)
            ) {
              reject(new RestrictedSessionError(method));
            } else if (payload.error) {
              const details = payload.message ? `: ${payload.message}` : '';
              reject(new Error(`BiDi error: ${JSON.stringify(payload.error)}${details}`));
            } else {
              resolve(payload.result);
            }
          }
        } catch {
          // ignore parse errors
        }
      };

      ws.on('message', messageHandler);

      const command = {
        id,
        method,
        params,
      };

      ws.send(JSON.stringify(command));
    });
  }

  async evaluate<T = unknown>(
    context: BrowsingContext.BrowsingContext,
    expression: string,
    sandbox?: string
  ): Promise<T> {
    return remoteValueToNative(await this.evaluateRaw(context, expression, sandbox)) as T;
  }

  async evaluateRaw(
    context: BrowsingContext.BrowsingContext,
    expression: string,
    sandbox?: string
  ): Promise<Script.RemoteValue> {
    const result = await this.sendCommand('script.evaluate', {
      expression,
      awaitPromise: true,
      target: { context, sandbox },
    });
    if (result.type === 'success') {
      return result.result;
    }
    throw new Error(
      `Script evaluation failed: ${result.exceptionDetails?.text ?? 'unknown error'}`
    );
  }

  async callFunction<T = unknown>(
    context: BrowsingContext.BrowsingContext,
    functionDeclaration: string,
    args: Script.LocalValue[],
    sandbox?: string
  ): Promise<T> {
    return remoteValueToNative(
      await this.callFunctionRaw(context, functionDeclaration, args, sandbox)
    ) as T;
  }

  async callFunctionRaw(
    context: BrowsingContext.BrowsingContext,
    functionDeclaration: string,
    args: Script.LocalValue[],
    sandbox?: string
  ): Promise<Script.RemoteValue> {
    const result = await this.sendCommand('script.callFunction', {
      functionDeclaration,
      arguments: args,
      awaitPromise: true,
      target: { context, sandbox },
    });
    if (result.type === 'success') {
      return result.result;
    }
    throw new Error(
      `Script evaluation failed: ${result.exceptionDetails?.text ?? 'unknown error'}`
    );
  }

  private listenForEvents(ws: any) {
    ws.on('message', (data: any) => {
      let payload: any;
      try {
        payload = JSON.parse(data.toString());
      } catch {
        // ignore parse errors
        return;
      }
      if (payload?.type === 'event' && payload.method) {
        try {
          this.emit(payload.method, payload.params);
        } catch (error) {
          logDebug(
            `Error emitting ${payload.method} event: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    });
  }

  /**
   * Wait for WebSocket to be in OPEN state
   */
  private async waitForWebSocketOpen(ws: any, timeout: number = 30000): Promise<void> {
    // Already open
    if (ws.readyState === 1) {
      return;
    }

    // Still connecting - wait for open event with timeout
    if (ws.readyState === 0) {
      return new Promise<void>((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          ws.off('open', onOpen);
          reject(new Error('Timeout waiting for WebSocket to open'));
        }, timeout);

        const onOpen = () => {
          clearTimeout(timeoutId);
          ws.off('open', onOpen);
          resolve();
        };
        ws.on('open', onOpen);

        // Without a listener, Node.js ends the whole server on a socket error.
        ws.on('error', (error: Error) => {
          clearTimeout(timeoutId);
          reject(new Error(`Could not connect to Firefox: ${error.message}`));
        });
      });
    }

    throw new Error(`WebSocket is not open: readyState ${ws.readyState}`);
  }
}
