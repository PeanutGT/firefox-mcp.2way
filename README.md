# Firefox MCP 2way

English | [繁體中文](README.zh-TW.md)

Let Claude Desktop, or any other MCP client, use **the Firefox you already have open**, with your logins and tabs. When you want isolation instead, switch to a clean, separate Firefox.

> This is an altered version of Mozilla's [firefox-mcp](https://github.com/mozilla/firefox-mcp). It is a personal project, not made or endorsed by Mozilla. See [About this project](#about-this-project).

## Why

Browser automation normally starts a fresh browser that knows nothing about you: no logins, no open tabs. That is right for testing, but not for everyday tasks on sites you are signed in to.

This project gives you both, as two modes of one MCP server:

| Mode | Which browser | Connected through | Best for |
| --- | --- | --- | --- |
| `attached` (default) | Your everyday Firefox | A small Firefox extension | Everyday tasks, sites that need your login |
| `new` | A separate, clean Firefox | WebDriver BiDi (Mozilla's original code) | Testing, web development, untrusted sites |

```text
                                    +--> extension -----> your everyday Firefox   (attached)
Claude --> MCP server --> driver ---+
                                    +--> WebDriver BiDi -> a separate Firefox     (new)
```

If a mode cannot connect, the server says so. It never moves to the other browser on its own.

## What you can use it for

Ask in plain language. For example, in `attached` mode:

- "List my open tabs and tell me which ones are about the same topic."
- "Summarize the article in my current tab."
- "Fill in this form with the details below, but don't submit it."
- "Take a screenshot of the whole page."

In `new` mode:

- "Switch to new mode, open my site on localhost:3000 and test the sign-up form."
- "Run this JavaScript on the page and show me the result."
- "Check the page for console errors and failed requests." (needs `--tool-preset developer`)

## Quick start

You need [Node.js](https://nodejs.org/) 20.19 or later, Firefox 153 or later, and Claude Desktop. The commands below are for Windows PowerShell.

### 1. Build the server

```powershell
git clone https://github.com/PeanutGT/firefox-mcp.2way.git
cd firefox-mcp.2way
npm ci
npm run build
```

### 2. Load the extension in Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and choose `extension/manifest.json`.
3. The options page opens (it is in Traditional Chinese). Click **複製** (Copy) to copy the secret.
4. If you see **允許存取網站** (Allow access to websites), click it.

### 3. Add the server to Claude Desktop

In Claude Desktop, open **Settings > Developer > Edit Config** and edit `claude_desktop_config.json`. If the file already has content, add only the `firefox` entry to `mcpServers`. Use your own path, with every backslash doubled:

```json
{
  "mcpServers": {
    "firefox": {
      "command": "node",
      "args": ["C:\\path\\to\\firefox-mcp.2way\\dist\\index.js"],
      "env": {
        "NODE_ENV": "production",
        "BROWSER_MODE": "attached",
        "EXTENSION_PORT": "8089",
        "EXTENSION_SECRET": "paste the secret here"
      }
    }
  }
}
```

Quit Claude Desktop completely, then open it again.

### 4. Check that it works

Ask Claude: **"Check the browser status."** You should see:

```text
Current mode: attached
- attached: connected (extension connected on ws://127.0.0.1:8089)
```

Then try: **"Open example.com and tell me what I can click."**

## Using it

**Switching modes.** Say "switch to new mode" or "switch back to attached mode". Claude uses the `switch_browser_mode` tool.

**Tools in `attached` mode:**

| Task | Tools |
| --- | --- |
| Tabs | `list_pages`, `new_page`, `select_page`, `close_page` |
| Navigation | `navigate_page`, `navigate_history`, `wait_for` |
| Reading | `take_snapshot`, `get_page_text`, `screenshot_page`, `screenshot_by_uid` |
| Acting | `click_by_uid`, `fill_by_uid`, `fill_form_by_uid` |
| Mode | `switch_browser_mode`, `get_browser_status` |
| Gemini | `ask_gemini_web`, `get_gemini_web_status` |

All other tools, such as `evaluate_script`, `press_key`, and the console and network tools, need `new` mode. See the [full tool reference](docs/tools.md).

**You can keep browsing.** Claude stays on the tab it selected while you use others. Opening or selecting a tab does bring it to the front.

**Asking Gemini.** `ask_gemini_web` types a question into your signed-in gemini.google.com tab and returns only the answer. It handles one question at a time, never retries, and leaves a draft you were typing alone. Gemini only answers in a visible window: if Firefox is minimized or completely covered, nothing is sent and the tool returns `WINDOW_HIDDEN`. Leave a part of the window uncovered, or pass `show_window` to bring it to the front. If Google changes the page, `get_gemini_web_status` shows which parts are no longer recognized, and the selectors to update are in `src/gemini/selectors.ts`.

## Settings

Set these in the `env` section of the Claude Desktop configuration:

| Variable | Default | Purpose |
| --- | --- | --- |
| `EXTENSION_SECRET` | none | Required for `attached` mode. Must match the extension's options page. At least 16 characters |
| `EXTENSION_PORT` | `8089` | Local port. Must match the options page |
| `BROWSER_MODE` | `attached` | Mode at startup: `attached` or `new` |
| `EXTENSION_BLOCKED_DOMAINS` | none | Sites Claude may not act on in `attached` mode, such as `mybank.com,example.org`. Includes subdomains |

`new` mode has many more options, such as headless mode, profiles and tool presets. See the [`new` mode reference](docs/new-mode.md).

## Safety

In `attached` mode, Claude acts **as you** on every site you are signed in to, and a malicious web page can try to trick it. Before you rely on it:

- Review sensitive actions in Claude instead of always allowing them.
- Block sites that must stay off limits, such as your bank, with `EXTENSION_BLOCKED_DOMAINS`.
- Keep `EXTENSION_SECRET` private. A program on your computer that has it can control your Firefox.

The connection stays on your computer (`127.0.0.1`), and both sides must prove that they know the secret. Values in password, one-time code and payment card fields are hidden from snapshots. Page content that Claude reads is sent to your MCP client like the rest of the conversation. [SECURITY.md](SECURITY.md) covers what is and is not protected.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| "The Firefox extension is not connected" | Check that Firefox is open, the extension is loaded, and the port and secret match on both sides |
| It stopped working after Firefox restarted | Firefox removes temporary add-ons when it closes. Load the extension again. If the secret changed, paste your old one into the options page and click **儲存** (Save) |
| "Port 8089 on 127.0.0.1 is already in use" | Another MCP client is running this server. Close it, since the extension serves one at a time |
| "Firefox does not let extensions access this page" | Firefox protects `about:` pages and some Mozilla sites. This cannot be changed |
| A click or typed text has no effect | Some sites only accept real user input. Do that step yourself, or use `new` mode |
| Claude cannot see part of a page, or stops at a pop-up | Content embedded from another site and alert dialogs are out of reach in `attached` mode |

To install the extension permanently, it has to be [signed by Mozilla](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/). You can do that without listing it publicly.

## Development

```powershell
npm run typecheck
npm run lint
npm run test:unit
npm run test:integration
```

Integration tests start real, separate Firefox instances. On Windows, macOS and Linux, their cleanup also closes any Firefox started with `--marionette`, so close yours first if you use that flag.

| Path | Contents |
| --- | --- |
| `extension/` | The Firefox extension (Manifest V3, no dependencies) |
| `src/drivers/` | The two modes, behind one `BrowserDriver` interface |
| `src/tools/` | The MCP tools |
| `src/firefox/` | Mozilla's WebDriver BiDi client |

[docs/testing.md](docs/testing.md) explains the test strategy.

## About this project

I'm [PeanutGT](https://github.com/PeanutGT). I cloned Mozilla's [firefox-mcp](https://github.com/mozilla/firefox-mcp) (version 0.11.2) and made this altered version, because I wanted Claude to work in the Firefox I use every day, not only in a separate one.

**From Mozilla:** the MCP server, the WebDriver BiDi client behind `new` mode, and most of the tools.

**Added or changed here:**

- The Firefox extension and `attached` mode
- Switching between the two modes, with `attached` as the default
- The secret check, the blocked sites list, and hidden values for sensitive fields in `attached` mode

This repository starts from a copy of Mozilla's code, so it does not contain their commit history. You can find that, and the original authors, in the [original repository](https://github.com/mozilla/firefox-mcp).

Please report problems with this version in [this repository's issues](https://github.com/PeanutGT/firefox-mcp.2way/issues), not to Mozilla.

## License

Same as the original: [MIT](LICENSE-MIT) or [Apache 2.0](LICENSE-APACHE), at your option.
