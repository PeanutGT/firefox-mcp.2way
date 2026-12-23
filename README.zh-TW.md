# Firefox MCP 2way

[English](README.md) | 繁體中文

> 本專案基於 Mozilla 的 [`mozilla/firefox-mcp`](https://github.com/mozilla/firefox-mcp)（0.11.2）修改，新增「日常 Firefox 接管模式」。這是獨立的衍生專案，並非 Mozilla 官方產品。沿用原本的 [MIT](LICENSE-MIT) / [Apache 2.0](LICENSE-APACHE) 雙授權。

讓 Claude Desktop 等 MCP 用戶端以兩種模式操控 Firefox：

| 模式 | 操控對象 | 連線方式 | 適合用途 |
| --- | --- | --- | --- |
| `attached`（預設） | 你正在使用的 Firefox，保留登入狀態、Cookie 與分頁 | Firefox 擴充功能 + 本機 WebSocket | 日常瀏覽、需要登入的網站 |
| `new` | 另外啟動的乾淨 Firefox | WebDriver BiDi（原專案的實作） | 自動化測試、隔離環境、網頁開發除錯 |

```text
                         +-> BiDiDriver ------ WebDriver BiDi -----> 獨立的 Firefox   (new)
MCP tools -> DriverManager
                         +-> ExtensionDriver - ws://127.0.0.1:8089 -> 擴充功能 -> 日常 Firefox (attached)
```

- 用 `switch_browser_mode` 切換模式，用 `get_browser_status` 查看目前模式與兩邊的連線狀態。
- 切換或連線失敗時會明確回報並留在原模式，不會自動改用另一個瀏覽器。

## 安裝（Windows + Claude Desktop）

需要 Node.js 20.19 以上與 Firefox 153 以上。

### 1. 建置

```powershell
git clone https://github.com/PeanutGT/firefox-mcp.2way.git
cd firefox-mcp.2way
npm ci
npm run build
```

### 2. 載入 Firefox 擴充功能

1. 在 Firefox 網址列輸入 `about:debugging#/runtime/this-firefox`。
2. 按「載入暫用附加元件」，選擇本專案的 `extension/manifest.json`。
3. 設定頁會自動開啟（之後可從 `about:addons` 進入）。若出現「尚未取得網站存取權」，按「允許存取網站」。
4. 按「複製」取得金鑰。

暫用附加元件會在 Firefox 關閉時移除，重新載入後金鑰可能改變。把原本的 `EXTENSION_SECRET` 貼回設定頁並儲存即可，不必修改 Claude 的設定。若要永久安裝，一般版 Firefox 只接受經 [addons.mozilla.org 簽署](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/)的擴充功能，可選擇「不公開上架」的自行發布方式。

### 3. 設定 Claude Desktop

在 Claude Desktop 開啟「Settings → Developer → Edit Config」編輯 `claude_desktop_config.json`（通常位於 `%APPDATA%\Claude\`，部分安裝版本在其他位置）。若檔案已有內容，只加入 `firefox` 這一段。路徑改成你的實際位置（反斜線要寫兩個）：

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
        "EXTENSION_SECRET": "貼上擴充功能設定頁的金鑰"
      }
    }
  }
}
```

從系統匣完全結束 Claude Desktop 後重新開啟。

### 4. 測試

1. 對 Claude 說「檢查瀏覽器狀態」，應看到 `Current mode: attached` 與 `attached: connected`，擴充功能設定頁也會顯示「已連線」。伺服器在第一次呼叫工具時才開始監聽，在那之前顯示未連線是正常的。
2. 「列出我開著的分頁」，應看到日常 Firefox 的分頁。
3. 「開啟 https://example.com 並告訴我頁面上有哪些可以點的東西」，會得到類似 `[1] <a> Learn more` 的清單。
4. 「切換到 new 模式並開啟 https://example.com」，會啟動另一個乾淨的 Firefox。

## 環境變數

| 變數 | 預設 | 說明 |
| --- | --- | --- |
| `BROWSER_MODE` | `attached` | 啟動時的模式，也可用 `--browser-mode` |
| `EXTENSION_PORT` | `8089` | WebSocket 連接埠，須與擴充功能設定頁相同，也可用 `--extension-port` |
| `EXTENSION_SECRET` | 無 | `attached` 模式必填，至少 16 個字元。只能用環境變數傳入，避免出現在程序清單 |
| `EXTENSION_BLOCKED_DOMAINS` | 無 | `attached` 模式下禁止操作的網域，以逗號分隔，包含子網域 |

## `attached` 模式的行為與限制

- 支援的工具：`list_pages`、`new_page`、`navigate_page`、`navigate_history`、`select_page`、`close_page`、`take_snapshot`、`get_page_text`、`wait_for`、`click_by_uid`、`fill_by_uid`、`fill_form_by_uid`、`screenshot_page`、`screenshot_by_uid`、`ask_gemini_web`、`get_gemini_web_status`。其他工具（console、network、`evaluate_script`、`press_key` 等）只能在 `new` 模式使用，呼叫時會回報錯誤。
- 分頁編號是 Firefox 的分頁 ID，不是順序。你移動或關閉分頁時，編號仍指向同一個分頁。
- 工具固定作用在選取的分頁，你可以同時瀏覽其他分頁。`new_page` 與 `select_page` 會把該分頁切到前景。
- `ask_gemini_web` 會在你已登入的 gemini.google.com 分頁送出問題，只回傳答案。一次只處理一題、不會自動重試，輸入框已有草稿時不會覆寫。Gemini 只在看得見的視窗中回答：Firefox 最小化或被完全蓋住時不會送出問題，並回傳 `WINDOW_HIDDEN`。請讓視窗露出一部分，或用 `show_window` 把它叫到前面。網頁改版時，先用 `get_gemini_web_status` 看哪些部分無法辨識，再更新 `src/gemini/selectors.ts`。
- 點擊與輸入是由腳本產生的事件。少數只接受真實使用者操作的網站功能可能沒有反應。
- 無法存取 `about:` 頁面、addons.mozilla.org 等 Firefox 禁止擴充功能存取的頁面，也無法讀取跨來源 iframe 的內容與處理 alert 對話框。
- 擴充功能同時只服務一個 MCP Server。多個用戶端都設定了本伺服器時，先使用 `attached` 的那個會占用連接埠，其他的會收到連接埠已被使用的錯誤，直到前者關閉。

> **安全提醒**：`attached` 模式下，AI 能以你已登入的身分操作網站，而網頁內容可能試圖誘導 AI。請在 MCP 用戶端逐次確認敏感操作，並用 `EXTENSION_BLOCKED_DOMAINS` 排除網路銀行等網站。防護範圍與未涵蓋的風險見 [SECURITY.md](SECURITY.md#attached-mode-browser_modeattached-the-default-of-this-fork)。

`new` 模式的完整參數與設定見 [docs/new-mode.md](docs/new-mode.md)（原專案文件）。
