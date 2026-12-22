'use strict';

const ALL_URLS = { origins: ['<all_urls>'] };
const REASONS = {
  auth: '金鑰不符，請確認 EXTENSION_SECRET',
  replaced: '已有另一個 Firefox 使用同一組金鑰連線',
  timeout: '伺服器沒有完成驗證',
};
const byId = (id) => document.getElementById(id);

function showMessage(text) {
  byId('message').textContent = text;
}

async function refreshStatus() {
  const { state, reason } = await browser.runtime.sendMessage({ type: 'getStatus' });
  const detail = REASONS[reason] ?? '等待 MCP Server 啟動，會自動重試';
  byId('status').dataset.state = state;
  byId('status').textContent = state === 'connected' ? '已連線' : `未連線：${detail}`;
}

async function refreshPermission() {
  byId('permission').hidden = await browser.permissions.contains(ALL_URLS);
}

async function loadForm() {
  const { secret, port } = await browser.storage.local.get({ secret: '', port: 8089 });
  byId('secret').value = secret;
  byId('port').value = port;
}

byId('settings').addEventListener('submit', async (event) => {
  event.preventDefault();
  await browser.storage.local.set({
    secret: byId('secret').value.trim(),
    port: byId('port').valueAsNumber,
  });
  showMessage('已儲存，正在重新連線。');
});

byId('regenerate').addEventListener('click', async () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  await browser.storage.local.set({ secret });
  byId('secret').value = secret;
  showMessage('已產生新金鑰。請更新 EXTENSION_SECRET 並重新啟動 MCP 用戶端。');
});

byId('reveal').addEventListener('click', () => {
  const hidden = byId('secret').type === 'password';
  byId('secret').type = hidden ? 'text' : 'password';
  byId('reveal').textContent = hidden ? '隱藏' : '顯示';
});

byId('copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText(byId('secret').value);
  showMessage('已複製金鑰。');
});

byId('grant').addEventListener('click', async () => {
  await browser.permissions.request(ALL_URLS);
  await refreshPermission();
});

browser.storage.onChanged.addListener(loadForm);
loadForm();
refreshPermission();
refreshStatus();
setInterval(refreshStatus, 2000);
