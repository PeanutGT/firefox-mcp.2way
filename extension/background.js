'use strict';

const DEFAULT_PORT = 8089;
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 5000;
// Two browsers sharing a secret would otherwise keep replacing each other.
const RECONNECT_REPLACED_MS = 60000;
const HEARTBEAT_MS = 15000;
const HANDSHAKE_TIMEOUT_MS = 5000;
const PAGE_LOAD_TIMEOUT_MS = 30000;
const NAVIGATION_START_TIMEOUT_MS = 3000;
const CLICK_START_TIMEOUT_MS = 300;
// Below the time the server waits for the answer to a click.
const CLICK_LOAD_TIMEOUT_MS = 8000;
const SAME_PAGE_GRACE_MS = 1500;
const MAX_PAGE_ATTEMPTS = 10;
const PAGE_RETRY_MS = 200;
const CLOSE_AUTH_FAILED = 4401;
const CLOSE_REPLACED = 4409;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function randomHex(bytes) {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

let settingsPromise = null;

function loadSettings() {
  settingsPromise ??= (async () => {
    const stored = await browser.storage.local.get(['secret', 'port']);
    const settings = {
      secret: stored.secret || randomHex(32),
      port: stored.port || DEFAULT_PORT,
    };
    if (!stored.secret) {
      await browser.storage.local.set(settings);
    }
    return settings;
  })().catch((error) => {
    settingsPromise = null;
    throw error;
  });
  return settingsPromise;
}

/** Stable until Firefox restarts, which is also how long tab ids stay valid. */
async function getInstanceId() {
  const { instanceId } = await browser.storage.session.get('instanceId');
  if (instanceId) {
    return instanceId;
  }
  const created = randomHex(16);
  await browser.storage.session.set({ instanceId: created });
  return created;
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

let socket = null;
let socketReady = false;
let awaitingPong = false;
let reconnectTimer = null;
let reconnectDelay = RECONNECT_MIN_MS;
let status = { state: 'disconnected', reason: null };

async function computeProof(secret, role, serverNonce, clientNonce) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const data = encoder.encode(`${role}:${serverNonce}:${clientNonce}`);
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, data)));
}

function connect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (socket) {
    return;
  }
  loadSettings().then(openSocket, (error) => {
    status = { state: 'disconnected', reason: String(error) };
    scheduleReconnect();
  });
}

function openSocket({ secret, port }) {
  if (socket) {
    return;
  }
  const current = new WebSocket(`ws://127.0.0.1:${port}`);
  socket = current;
  socketReady = false;
  awaitingPong = false;
  let failure = null;
  let expectedProof = null;
  if (status.state !== 'disconnected') {
    status = { state: 'disconnected', reason: null };
  }

  const fail = (reason) => {
    failure = reason;
    current.close();
  };
  const handshakeTimer = setTimeout(() => fail('timeout'), HANDSHAKE_TIMEOUT_MS);

  const handshake = async (message) => {
    if (message.type === 'challenge' && !expectedProof && typeof message.nonce === 'string') {
      const nonce = randomHex(32);
      expectedProof = await computeProof(secret, 'server', message.nonce, nonce);
      const proof = await computeProof(secret, 'extension', message.nonce, nonce);
      current.send(
        JSON.stringify({ type: 'auth', nonce, proof, instanceId: await getInstanceId() })
      );
    } else if (message.type === 'ready' && expectedProof && message.proof === expectedProof) {
      clearTimeout(handshakeTimer);
      socketReady = true;
      reconnectDelay = RECONNECT_MIN_MS;
      status = { state: 'connected', reason: null };
    } else {
      fail('auth');
    }
  };

  current.addEventListener('message', (event) => {
    if (socket !== current) {
      return;
    }
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!socketReady) {
      handshake(message).catch(() => fail('auth'));
    } else if (message.type === 'pong') {
      awaitingPong = false;
    } else if (message.type === 'request') {
      answer(current, message);
    }
  });

  current.addEventListener('close', (event) => {
    clearTimeout(handshakeTimer);
    if (socket !== current) {
      return;
    }
    socket = null;
    socketReady = false;
    if (event.code === CLOSE_AUTH_FAILED) {
      failure = 'auth';
    } else if (event.code === CLOSE_REPLACED) {
      failure = 'replaced';
      reconnectDelay = RECONNECT_REPLACED_MS;
    }
    status = { state: 'disconnected', reason: failure };
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
}

function reconnectNow() {
  const previous = socket;
  socket = null;
  socketReady = false;
  previous?.close();
  reconnectDelay = RECONNECT_MIN_MS;
  connect();
}

async function answer(target, { id, method, params }) {
  let response;
  try {
    const command = Object.hasOwn(COMMANDS, method) ? COMMANDS[method] : null;
    if (!command) {
      throw new Error(`Unknown command "${method}". Update the extension.`);
    }
    response = { ok: true, result: (await command(params ?? {})) ?? null };
  } catch (error) {
    response = { ok: false, error: error?.message || String(error) };
  }
  if (target.readyState === WebSocket.OPEN) {
    target.send(JSON.stringify({ type: 'response', id, ...response }));
  }
}

function heartbeat() {
  // Firefox suspends an idle background page after 30 s, sockets and timers
  // included. Calling an extension API is what counts as activity.
  browser.runtime.getPlatformInfo();
  if (!socketReady) {
    return;
  }
  if (awaitingPong) {
    socket.close();
    return;
  }
  awaitingPong = true;
  socket.send(JSON.stringify({ type: 'ping' }));
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

async function getTab(tabId) {
  try {
    return await browser.tabs.get(tabId);
  } catch {
    throw new Error(`Tab [${tabId}] was closed. Use list_pages and select_page.`);
  }
}

/** Resolves once the DOM of the current document is ready, false if the page is off limits. */
async function isScriptable(tabId) {
  try {
    await browser.scripting.executeScript({ target: { tabId }, func: () => true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Run `trigger` and wait for the navigation it starts.
 * Resolves to false if the tab stayed on the same page.
 * @param reload The navigation leads to the URL the tab already shows
 */
async function waitForNavigation(
  tabId,
  wait,
  trigger,
  {
    reload = false,
    startTimeoutMs = NAVIGATION_START_TIMEOUT_MS,
    loadTimeoutMs = PAGE_LOAD_TIMEOUT_MS,
  } = {}
) {
  const { url: startUrl } = await getTab(tabId);
  let settle;
  let fail;
  const finished = new Promise((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  let started = false;
  let stayedTimer = null;
  // The previous page also completes when its load gets interrupted, and a
  // download completes without leaving it. Only the first is followed by a load.
  const checkIfStayed = async () => {
    const tab = await getTab(tabId);
    if (tab.status === 'complete' && tab.url === startUrl) {
      settle(false);
    }
  };
  const onUpdated = (id, change, tab) => {
    if (id !== tabId) {
      return;
    }
    if (change.status === 'loading' || change.url) {
      started = true;
    }
    if (!started) {
      return;
    }
    const complete = tab.status === 'complete';
    if (!reload && tab.url === startUrl) {
      if (complete) {
        clearTimeout(stayedTimer);
        stayedTimer = setTimeout(() => checkIfStayed().catch(fail), SAME_PAGE_GRACE_MS);
      }
    } else if (complete) {
      settle(true);
    } else if (change.url && wait !== 'complete') {
      isScriptable(tabId).then((ready) => ready && settle(true));
    }
  };
  const onRemoved = (id) => {
    if (id === tabId) {
      fail(new Error(`Tab [${tabId}] was closed while loading`));
    }
  };
  let startTimer = null;
  const loadTimer = setTimeout(
    () => fail(new Error(`the page was still loading after ${loadTimeoutMs / 1000} s`)),
    loadTimeoutMs
  );
  browser.tabs.onUpdated.addListener(onUpdated, { tabId, properties: ['status', 'url'] });
  browser.tabs.onRemoved.addListener(onRemoved);
  try {
    await trigger();
    startTimer = setTimeout(() => started || settle(false), startTimeoutMs);
    return await finished;
  } finally {
    clearTimeout(startTimer);
    clearTimeout(stayedTimer);
    clearTimeout(loadTimer);
    browser.tabs.onUpdated.removeListener(onUpdated);
    browser.tabs.onRemoved.removeListener(onRemoved);
  }
}

function isSameDocument(from, to) {
  if (!URL.canParse(from) || !URL.canParse(to)) {
    return false;
  }
  const [a, b] = [new URL(from), new URL(to)];
  const hash = b.hash;
  a.hash = '';
  b.hash = '';
  return hash !== '' && a.href === b.href;
}

async function navigate(tabId, url, wait = 'interactive') {
  const tab = await getTab(tabId);
  const trigger = () => browser.tabs.update(tabId, { url });
  if (wait === 'none' || isSameDocument(tab.url, url)) {
    await trigger();
    return;
  }
  const reload = URL.canParse(url) && new URL(url).href === tab.url;
  const navigated = await waitForNavigation(tabId, wait, trigger, { reload });
  if (navigated && /^https?:/.test(url) && !(await isScriptable(tabId))) {
    throw new Error(
      `${url} cannot be accessed: it failed to load, or Firefox does not let extensions run on it`
    );
  }
}

// ---------------------------------------------------------------------------
// Page access
// ---------------------------------------------------------------------------

async function describeAccessError(tabId, error) {
  if (!(await browser.permissions.contains({ origins: ['<all_urls>'] }))) {
    return 'The extension may not access websites. Grant the permission on its options page.';
  }
  const { url } = await getTab(tabId);
  return `Firefox does not let extensions access this page (${url}): ${error.message}`;
}

/** Inject the content script and send it a command. Resolves to its raw answer. */
async function sendToContentScript(tabId, message) {
  for (let attempt = 1; ; attempt++) {
    let injected = false;
    try {
      await browser.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      injected = true;
      return await browser.tabs.sendMessage(tabId, message, { frameId: 0 });
    } catch (error) {
      // Both steps fail while the tab changes pages. Nothing received the
      // command in these cases, so trying again cannot repeat an action.
      const undelivered = !injected || /Receiving end does not exist/.test(error.message);
      if (!undelivered) {
        throw error;
      }
      if (attempt >= MAX_PAGE_ATTEMPTS) {
        throw new Error(await describeAccessError(tabId, error));
      }
      await new Promise((resolve) => setTimeout(resolve, PAGE_RETRY_MS));
    }
  }
}

async function callPage(tabId, method, params = {}) {
  const tab = await getTab(tabId);
  if (tab.discarded) {
    await waitForNavigation(tabId, 'interactive', () => browser.tabs.reload(tabId), {
      reload: true,
    });
  }
  const answer = await sendToContentScript(tabId, { method, params });
  if (!answer) {
    throw new Error('The page changed before it answered. Take a new snapshot to see the result.');
  }
  if (answer.error) {
    throw new Error(answer.error);
  }
  return answer.result;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const pageCommand =
  (method) =>
  ({ tabId, ...params }) =>
    callPage(tabId, method, params);

const COMMANDS = {
  async listTabs() {
    const [tabs, focused] = await Promise.all([
      browser.tabs.query({}),
      browser.tabs.query({ active: true, lastFocusedWindow: true }),
    ]);
    return tabs.map(({ id, title, url }) => ({
      id,
      title: title ?? '',
      url: url ?? '',
      active: id === focused[0]?.id,
    }));
  },

  async switchTab({ tabId }) {
    const tab = await getTab(tabId);
    const activate = () => browser.tabs.update(tabId, { active: true });
    await (tab.discarded
      ? waitForNavigation(tabId, 'interactive', activate, { reload: true })
      : activate());
  },

  /** Bring the window of a tab to the front. */
  async showWindow({ tabId }) {
    const { windowId } = await getTab(tabId);
    const { state } = await browser.windows.get(windowId);
    const isVisible = async () => (await callPage(tabId, 'find', { targets: {} })).visible;
    if (state !== 'minimized') {
      await browser.windows.update(windowId, { focused: true });
      await sleep(500);
      if (await isVisible()) {
        return;
      }
      // Windows does not let a program in the background raise its window, but
      // a window which is restored comes to the front.
      await browser.windows.update(windowId, { state: 'minimized' });
    }
    await browser.windows.update(windowId, {
      state: state === 'minimized' ? 'normal' : state,
      focused: true,
    });
  },

  async openTab({ url, wait }) {
    const { id: tabId } = await browser.tabs.create({ url: 'about:blank' });
    try {
      await navigate(tabId, url, wait);
      return { tabId };
    } catch (error) {
      const tab = await browser.tabs.get(tabId).catch(() => null);
      if (tab?.url === 'about:blank' && tab.status === 'complete') {
        await browser.tabs.remove(tabId);
        throw error;
      }
      return { tabId, error: error.message };
    }
  },

  async closeTab({ tabId }) {
    await getTab(tabId);
    await browser.tabs.remove(tabId);
  },

  navigate: ({ tabId, url, wait }) => navigate(tabId, url, wait),

  async navigateHistory({ tabId, direction }) {
    await getTab(tabId);
    const navigated = await waitForNavigation(tabId, 'interactive', () =>
      direction === 'back' ? browser.tabs.goBack(tabId) : browser.tabs.goForward(tabId)
    );
    if (!navigated) {
      throw new Error(`There is no page to go ${direction} to`);
    }
  },

  async screenshot({ tabId, fullPage, uid, documentId }) {
    await getTab(tabId);
    const options = { format: 'png' };
    if (fullPage || uid !== undefined) {
      options.rect = await callPage(tabId, 'measure', { uid, documentId });
      options.scale = 1;
    }
    // captureVisibleTab would capture whichever tab the user is looking at.
    return browser.tabs.captureTab(tabId, options);
  },

  /** Also waits for the page the click opens, so that the next command applies to it. */
  async click({ tabId, ...params }) {
    let clicked = false;
    try {
      await waitForNavigation(
        tabId,
        'interactive',
        async () => {
          await callPage(tabId, 'click', params);
          clicked = true;
        },
        { startTimeoutMs: CLICK_START_TIMEOUT_MS, loadTimeoutMs: CLICK_LOAD_TIMEOUT_MS }
      );
    } catch (error) {
      // A slow page, or a tab closed by the click, does not make the click fail.
      if (!clicked) {
        throw error;
      }
    }
  },

  snapshot: pageCommand('snapshot'),
  pageText: pageCommand('pageText'),
  isPresent: pageCommand('isPresent'),
  find: pageCommand('find'),
  fill: pageCommand('fill'),
};

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

browser.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') {
    browser.runtime.openOptionsPage();
  }
  connect();
});

// Registered so that Firefox starts the background page: at startup, and when
// the user switches tabs in case it got suspended anyway.
browser.runtime.onStartup.addListener(connect);
browser.tabs.onActivated.addListener(() => {
  if (!socket && !reconnectTimer) {
    connect();
  }
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !(changes.secret || changes.port)) {
    return;
  }
  settingsPromise = null;
  reconnectNow();
});

browser.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== browser.runtime.id || sender.tab?.url?.startsWith('http')) {
    return undefined;
  }
  return message?.type === 'getStatus' ? Promise.resolve(status) : undefined;
});

setInterval(heartbeat, HEARTBEAT_MS);
connect();
