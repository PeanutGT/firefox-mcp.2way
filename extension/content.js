'use strict';

// Injected on demand, possibly several times in the same document.
if (!globalThis.firefoxMcp2way) {
  globalThis.firefoxMcp2way = true;

  const MAX_ELEMENTS = 2000;
  const MAX_LABEL_CHARS = 100;
  const MAX_TEXT_CHARS = 4000;
  const MAX_OPTIONS = 15;
  const INTERACTIVE_SELECTOR = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'textarea',
    'select',
    'summary',
    '[contenteditable]:not([contenteditable="false"])',
    '[onclick]',
    ...[
      'button',
      'link',
      'checkbox',
      'radio',
      'switch',
      'tab',
      'option',
      'menuitem',
      'menuitemcheckbox',
      'menuitemradio',
      'combobox',
      'textbox',
      'searchbox',
      'slider',
    ].map((role) => `[role="${role}"]`),
  ].join(',');
  const BUTTON_TYPES = new Set(['button', 'submit', 'reset', 'image']);
  const TOGGLE_TYPES = new Set(['checkbox', 'radio']);
  const SENSITIVE_AUTOCOMPLETE = /\b(current-password|new-password|one-time-code|cc-\w+)/;
  const SENSITIVE_NAME = /passw|passcode|pwd|secret|token|otp|cvv|cvc|ssn|card.?(number|num|no)\b/i;

  // Identifies this document: UIDs restart from 1 in every document, so a UID
  // from the previous page must not be applied to this one.
  const documentId = Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) =>
    part.toString(16)
  ).join('-');
  const uidByElement = new WeakMap();
  const elementByUid = new Map();
  const seenAsPassword = new WeakSet();
  let nextUid = 1;

  // Elements of iframes belong to another window, where `instanceof` fails.
  const tagOf = (el) => el.localName;
  const clean = (text) => (text ?? '').replace(/\s+/g, ' ').trim();
  const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}...` : text);

  function isVisible(el) {
    if (!el.checkVisibility({ visibilityProperty: true })) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isSensitive(el) {
    if (el.type === 'password') {
      seenAsPassword.add(el);
    }
    // A "show password" button turns the input into a text input.
    return (
      seenAsPassword.has(el) ||
      SENSITIVE_AUTOCOMPLETE.test(el.getAttribute('autocomplete') ?? '') ||
      SENSITIVE_NAME.test(`${el.name ?? ''} ${el.id}`)
    );
  }

  /** Visit root and its descendants, open shadow roots and same-origin iframes included. */
  function* walk(root) {
    if (root.nodeType === Node.ELEMENT_NODE) {
      yield root;
      if (root.shadowRoot) {
        yield* walk(root.shadowRoot);
      }
      if (tagOf(root) === 'iframe' && isVisible(root)) {
        let inner = null;
        try {
          inner = root.contentDocument;
        } catch {
          // Cross-origin
        }
        if (inner?.documentElement) {
          yield* walk(inner.documentElement);
        }
      }
    }
    for (const child of root.children) {
      yield* walk(child);
    }
  }

  function getUid(el) {
    let uid = uidByElement.get(el);
    if (!uid) {
      uid = String(nextUid++);
      uidByElement.set(el, uid);
      elementByUid.set(uid, new WeakRef(el));
    }
    return uid;
  }

  function resolveUid(uid, expectedDocumentId) {
    const el = elementByUid.get(String(uid))?.deref();
    if (expectedDocumentId !== documentId || !el?.isConnected) {
      throw new Error(`UID ${uid} is stale`);
    }
    return el;
  }

  function getLabel(el) {
    const root = el.getRootNode();
    const labelledBy = (el.getAttribute('aria-labelledby') ?? '')
      .split(/\s+/)
      .map((id) => (id ? root.getElementById?.(id)?.textContent : ''))
      .join(' ');
    const candidates = [
      el.getAttribute('aria-label'),
      labelledBy,
      tagOf(el) === 'input' && BUTTON_TYPES.has(el.type) ? el.value || el.alt : '',
      // The text of these is their value, which is reported apart.
      ['input', 'textarea', 'select'].includes(tagOf(el)) ? '' : el.innerText,
      ...Array.from(el.labels ?? [], (label) =>
        label.contains(el) && tagOf(el) === 'select' ? '' : label.innerText
      ),
      el.getAttribute('placeholder'),
      el.getAttribute('title'),
      el.querySelector?.('img[alt]')?.getAttribute('alt'),
      el.getAttribute('name'),
    ];
    return candidates.map(clean).find((text) => text !== '') ?? '';
  }

  function describe(el, untruncated) {
    const tag = tagOf(el);
    const max = untruncated ? Infinity : MAX_LABEL_CHARS;
    const role = el.getAttribute('role');
    const kind = tag === 'input' ? `input:${el.type}` : role ? `${tag} role=${role}` : tag;
    const parts = [`[${getUid(el)}] <${kind}>`];
    const label = getLabel(el);
    if (label) {
      parts.push(clip(label, max));
    }
    if (tag === 'a' && el.href) {
      parts.push(`href="${clip(String(el.href), max)}"`);
    }
    if (tag === 'select') {
      const options = Array.from(el.options, (option) => clean(option.label));
      const shown = options.slice(0, untruncated ? Infinity : MAX_OPTIONS);
      const hidden = options.length - shown.length;
      parts.push(`value="${clean(el.selectedOptions[0]?.label)}"`);
      parts.push(`options=[${shown.join(' | ')}${hidden > 0 ? ` | +${hidden} more` : ''}]`);
    } else if (TOGGLE_TYPES.has(el.type)) {
      parts.push(el.checked ? 'checked' : 'unchecked');
    } else if ((tag === 'input' && !BUTTON_TYPES.has(el.type)) || tag === 'textarea') {
      const sensitive = isSensitive(el);
      if (el.value) {
        parts.push(sensitive ? 'value=[redacted]' : `value="${clip(clean(el.value), max)}"`);
      }
    }
    for (const state of ['checked', 'selected', 'expanded', 'pressed']) {
      const value = el.getAttribute(`aria-${state}`);
      if (value) {
        parts.push(`${state}=${value}`);
      }
    }
    if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') {
      parts.push('disabled');
    }
    return parts.join(' ');
  }

  function query(selector) {
    const matches = [];
    for (const el of walk(document.documentElement)) {
      if (el.matches(selector)) {
        matches.push(el);
      }
    }
    return matches;
  }

  /** Excludes the content of form fields. */
  function visibleText(root) {
    return root.innerText ?? root.textContent ?? '';
  }

  function assertUsable(uid, el) {
    if (!isVisible(el)) {
      throw new Error(`Element ${uid} is not visible`);
    }
    if (el.matches(':disabled')) {
      throw new Error(`Element ${uid} is disabled`);
    }
  }

  function click(el, clickCount) {
    const view = el.ownerDocument.defaultView;
    const rect = el.getBoundingClientRect();
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      detail: clickCount,
    };
    el.dispatchEvent(new view.PointerEvent('pointerdown', { ...init, isPrimary: true }));
    if (el.dispatchEvent(new view.MouseEvent('mousedown', init))) {
      el.focus?.({ preventScroll: true });
    }
    el.dispatchEvent(new view.PointerEvent('pointerup', { ...init, isPrimary: true }));
    el.dispatchEvent(new view.MouseEvent('mouseup', init));
    if (el.click) {
      el.click();
    } else {
      el.dispatchEvent(new view.MouseEvent('click', init));
    }
    if (clickCount === 2) {
      el.dispatchEvent(new view.MouseEvent('dblclick', init));
    }
  }

  function fill(uid, el, value) {
    const tag = tagOf(el);
    const view = el.ownerDocument.defaultView;
    const notify = (inputType) => {
      el.dispatchEvent(
        new view.InputEvent('input', { bubbles: true, composed: true, inputType, data: value })
      );
      el.dispatchEvent(new view.Event('change', { bubbles: true }));
    };
    if (tag === 'select') {
      const options = Array.from(el.options);
      const option =
        options.find((o) => o.value === value) ?? options.find((o) => clean(o.label) === value);
      if (!option || option.disabled) {
        throw new Error(`Element ${uid} has no enabled option "${value}"`);
      }
      el.focus();
      el.value = option.value;
      notify();
      return;
    }
    if (tag === 'textarea' || tag === 'input') {
      if (TOGGLE_TYPES.has(el.type) || BUTTON_TYPES.has(el.type) || el.type === 'file') {
        throw new Error(`Element ${uid} is an input of type ${el.type}, which cannot be filled`);
      }
      if (el.readOnly) {
        throw new Error(`Element ${uid} is read-only`);
      }
      el.focus();
      // Content scripts see the native setter, not the one React installs on
      // the element to track its value. React therefore notices the change.
      el.value = value;
      notify('insertText');
      if (value !== '' && el.value === '') {
        throw new Error(`Element ${uid} rejected the value: wrong format for type ${el.type}`);
      }
      return;
    }
    if (el.isContentEditable) {
      el.focus();
      view.getSelection().selectAllChildren(el);
      el.ownerDocument.execCommand(value === '' ? 'delete' : 'insertText', false, value);
      return;
    }
    throw new Error(`Element ${uid} is not editable`);
  }

  const COMMANDS = {
    snapshot({ selector, includeText, untruncated }) {
      let root = document.documentElement;
      if (selector) {
        root = query(selector)[0];
        if (!root) {
          throw new Error(`No element matches selector "${selector}"`);
        }
      }
      const elements = [];
      let truncated = false;
      for (const el of walk(root)) {
        if (el.type === 'password') {
          seenAsPassword.add(el);
        }
        if (!el.matches(INTERACTIVE_SELECTOR) || !isVisible(el)) {
          continue;
        }
        if (elements.length >= MAX_ELEMENTS) {
          truncated = true;
          break;
        }
        elements.push(describe(el, untruncated));
      }
      const text = includeText
        ? visibleText(selector ? root : (document.body ?? root))
            .replace(/[ \t]+/g, ' ')
            .replace(/\s*\n\s*/g, '\n')
            .trim()
        : '';
      return {
        documentId,
        title: document.title,
        url: location.href,
        elements,
        text: untruncated ? text : clip(text, MAX_TEXT_CHARS),
        truncated,
      };
    },

    pageText: () => visibleText(document.body ?? document.documentElement),

    isPresent({ text, selector }) {
      if (selector) {
        return query(selector).some(isVisible);
      }
      const wanted = clean(text);
      for (const el of walk(document.documentElement)) {
        const isRoot = el === el.ownerDocument.body || el.parentNode === el.getRootNode();
        if (isRoot && clean(visibleText(el)).includes(wanted)) {
          return true;
        }
      }
      return false;
    },

    /** Area to capture, relative to the top document. */
    measure({ uid, documentId: expected }) {
      if (uid === undefined) {
        const { scrollWidth, scrollHeight } = document.documentElement;
        return { x: 0, y: 0, width: scrollWidth, height: scrollHeight };
      }
      const el = resolveUid(uid, expected);
      if (!isVisible(el)) {
        throw new Error(`Element ${uid} is not visible`);
      }
      const rect = el.getBoundingClientRect();
      let { x, y } = rect;
      for (let view = el.ownerDocument.defaultView; view !== window; view = view.parent) {
        const frame = view.frameElement;
        const frameRect = frame.getBoundingClientRect();
        x += frameRect.x + frame.clientLeft;
        y += frameRect.y + frame.clientTop;
      }
      return { x: x + scrollX, y: y + scrollY, width: rect.width, height: rect.height };
    },

    click({ uid, documentId: expected, dblClick }) {
      const el = resolveUid(uid, expected);
      assertUsable(uid, el);
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      click(el, 1);
      if (dblClick) {
        click(el, 2);
      }
    },

    fill({ uid, documentId: expected, value }) {
      const el = resolveUid(uid, expected);
      assertUsable(uid, el);
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      fill(uid, el, value);
    },
  };

  browser.runtime.onMessage.addListener(async ({ method, params }) => {
    try {
      return { result: COMMANDS[method](params) };
    } catch (error) {
      return { error: error?.message || String(error) };
    }
  });
}
