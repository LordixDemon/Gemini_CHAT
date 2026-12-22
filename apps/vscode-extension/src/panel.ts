import * as vscode from 'vscode';
import { BridgeControlStatus, BridgeHandle } from './bridge-types.js';

export class RemoteWebviewManager implements vscode.WebviewViewProvider {
  public static readonly viewType = 'antigravityRemote.sidebarView';

  private sidebarView?: vscode.WebviewView;
  private standalonePanel?: vscode.WebviewPanel;
  private pollTimer?: NodeJS.Timeout;

  constructor(
    private readonly getBridge: () => BridgeHandle | undefined,
    private readonly onStatus?: (status: BridgeControlStatus) => void,
  ) {}

  public startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.refreshAll();
    }, 1500);
  }

  public dispose(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.standalonePanel?.dispose();
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.sidebarView = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.buildHtml();
    this.bindMessages(webviewView.webview);
    webviewView.onDidDispose(() => {
      this.sidebarView = undefined;
    });
    void this.refreshAll();
  }

  public openStandalonePanel(): void {
    if (this.standalonePanel) {
      this.standalonePanel.reveal(vscode.ViewColumn.Beside);
      void this.refreshAll();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'antigravityRemotePanel',
      'Antigravity Remote Control',
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    this.standalonePanel = panel;
    panel.webview.html = this.buildHtml();
    this.bindMessages(panel.webview);
    panel.onDidDispose(() => {
      this.standalonePanel = undefined;
    });
    void this.refreshAll();
  }

  public async refreshAll(providedStatus?: BridgeControlStatus): Promise<void> {
    const handle = this.getBridge();
    if (!handle) return;
    try {
      const status = providedStatus || (await handle.client.getControlStatus());
      this.onStatus?.(status);
      const msg = { type: 'status', status };
      this.sidebarView?.webview.postMessage(msg);
      this.standalonePanel?.webview.postMessage(msg);
    } catch {
      // Ignore transient refresh failure
    }
  }

  private bindMessages(webview: vscode.Webview): void {
    webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      const handle = this.getBridge();
      if (!handle) return;
      try {
        switch (msg.action) {
          case 'ready': {
            await this.refreshAll();
            break;
          }
          case 'rotatePin': {
            const st = await handle.client.rotatePin();
            await this.refreshAll(st);
            break;
          }
          case 'revokeDevice': {
            const st = await handle.client.revokeDevice(String(msg.deviceId || ''));
            await this.refreshAll(st);
            break;
          }
          case 'updateSettings': {
            const st = await handle.client.updateSettings(
              (msg.settings as Record<string, unknown>) || {},
            );
            await this.refreshAll(st);
            break;
          }
          case 'decideApproval': {
            await handle.client.decideApproval(msg);
            await this.refreshAll();
            break;
          }
          case 'saveChanges': {
            const st = await handle.client.saveChanges(
              Array.isArray(msg.paths) ? (msg.paths as string[]) : undefined,
            );
            await this.refreshAll(st);
            break;
          }
          case 'revertChanges': {
            const st = await handle.client.revertChanges({
              paths: Array.isArray(msg.paths) ? (msg.paths as string[]) : undefined,
              all: Boolean(msg.all),
            });
            await this.refreshAll(st);
            break;
          }
          case 'copyUrl': {
            await vscode.env.clipboard.writeText(String(msg.url || ''));
            void vscode.window.showInformationMessage('Pairing URL copied to clipboard.');
            break;
          }
          case 'discoverPeers': {
            const res = await handle.client.discoverPeers({ timeoutMs: 1200 });
            webview.postMessage({ type: 'peersDiscovered', discovered: res.discovered || [] });
            await this.refreshAll();
            break;
          }
          case 'pairPeer': {
            const res = await handle.client.pairPeer({
              lanUrl: String(msg.lanUrl || ''),
              pin: String(msg.pin || ''),
              pairingInput: String(msg.pairingInput || ''),
            });
            webview.postMessage({
              type: 'peerPairResult',
              ok: Boolean(res.ok),
              error: res.error || '',
              peer: res.peer || null,
            });
            await this.refreshAll(res.status);
            break;
          }
          case 'removePeer': {
            const res = await handle.client.removePeer(String(msg.peerId || ''));
            await this.refreshAll(res.status);
            break;
          }
          case 'rpc': {
            const res = await handle.client.callRpc(
              String(msg.type || ''),
              (msg.payload as Record<string, unknown>) || {},
              'Antigravity IDE',
            );
            webview.postMessage({
              type: 'rpcResult',
              reqId: msg.reqId,
              ok: Boolean(res.ok),
              rpcType: res.type || '',
              payload: res.payload || {},
            });
            if (msg.type === 'chat.send' || msg.type === 'chat.new' || msg.type === 'chat.stop') {
              await this.refreshAll();
            }
            break;
          }
          case 'fetchImage': {
            const img = await handle.client.fetchImage({
              path: String(msg.path || ''),
              conversationId: String(msg.conversationId || ''),
              peerId: String(msg.peerId || ''),
            });
            webview.postMessage({
              type: 'imageResult',
              reqId: msg.reqId,
              ok: Boolean(img.ok),
              mimeType: img.mimeType || 'image/png',
              base64Data: img.buffer ? img.buffer.toString('base64') : '',
              error: img.error || '',
            });
            break;
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`Antigravity Remote: ${errMsg}`);
      }
    });
  }

  private buildHtml(): string {
    return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    :root {
      --bg: var(--vscode-sideBar-background, #090D14);
      --card: var(--vscode-editorWidget-background, #101622);
      --border: var(--vscode-panel-border, #222F46);
      --fg: var(--vscode-foreground, #F1F5F9);
      --muted: var(--vscode-descriptionForeground, #94A3B8);
      --accent: #38BDF8;
      --live: #10B981;
      --warn: #F59E0B;
      --danger: #EF4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; padding: 12px;
      background: var(--bg); color: var(--fg);
      font-family: var(--vscode-font-family, sans-serif);
      font-size: 12.5px;
    }
    .stack { display: flex; flex-direction: column; gap: 10px; }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 11px;
    }
    .row-between { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .qr-box {
      width: 176px; height: 176px; margin: 8px auto;
      border-radius: 10px; overflow: hidden;
      border: 1px solid rgba(255, 255, 255, 0.18);
      background: #FFFFFF; padding: 4px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.28);
    }
    .qr-box svg { width: 100%; height: 100%; display: block; }
    .pin {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 20px; font-weight: 700; color: var(--accent);
      letter-spacing: 0.1em; text-align: center; margin: 4px 0;
    }
    .muted { color: var(--muted); font-size: 11px; }
    input, select {
      width: 100%; padding: 6px 8px;
      background: var(--vscode-input-background, #090D14);
      color: var(--vscode-input-foreground, #F1F5F9);
      border: 1px solid var(--border); border-radius: 5px;
      font-size: 12px;
    }
    button {
      background: var(--accent); color: #051320;
      border: none; border-radius: 5px;
      padding: 6px 10px; font-weight: 600; font-size: 11.5px;
      cursor: pointer;
    }
    button.ghost {
      background: transparent; color: var(--fg);
      border: 1px solid var(--border);
    }
    button.active {
      border-color: var(--accent);
      background: rgba(56, 189, 248, 0.16);
      color: var(--accent);
    }
    .modes { display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px; margin-top: 6px; }
    .pill {
      padding: 2px 7px; border-radius: 99px; font-size: 11px;
      background: rgba(16, 185, 129, 0.16); color: var(--live);
    }
    .hidden { display: none !important; }
    .warn-card { border-color: var(--warn); }
    .danger-btn { background: rgba(239, 68, 68, 0.16); color: #FCA5A5; border: 1px solid var(--danger); }
    .host-tag {
      padding: 1px 6px; border-radius: 99px; font-size: 10px;
      background: rgba(56, 189, 248, 0.16); color: var(--accent); white-space: nowrap;
    }
    .sess-btn {
      width: 100%; text-align: left; background: rgba(255,255,255,0.02);
      color: var(--fg); border: 1px solid var(--border); border-radius: 6px;
      padding: 7px 8px; display: flex; flex-direction: column; gap: 2px;
    }
    .sess-btn:hover { border-color: var(--accent); }
    .chat-box {
      max-height: 260px; overflow-y: auto; display: flex; flex-direction: column; gap: 6px;
      padding: 6px; background: rgba(0,0,0,0.22); border: 1px solid var(--border); border-radius: 6px;
    }
    .bubble-u {
      align-self: flex-end; max-width: 88%; padding: 6px 8px; border-radius: 8px;
      background: rgba(56,189,248,0.16); border: 1px solid rgba(56,189,248,0.35);
      white-space: pre-wrap; word-break: break-word;
    }
    .bubble-a {
      padding: 6px 8px; border-radius: 8px; background: var(--card); border: 1px solid var(--border);
      white-space: pre-wrap; word-break: break-word;
    }
    .bubble-img { max-width: 100%; max-height: 180px; border-radius: 6px; display: block; margin: 4px 0; }
    textarea {
      width: 100%; padding: 6px 8px; resize: vertical;
      background: var(--vscode-input-background, #090D14);
      color: var(--vscode-input-foreground, #F1F5F9);
      border: 1px solid var(--border); border-radius: 5px; font-family: inherit; font-size: 12px;
    }
  </style>
</head>
<body>
  <div class="stack">
    <!-- LAN Peers & Remote Chat Cockpit -->
    <div class="card stack">
      <div class="row-between">
        <strong>LAN Машины и Удалённые чаты</strong>
        <button id="btnDiscoverPeers" class="ghost">Найти в LAN</button>
      </div>
      <div id="discoveredBox" class="stack hidden"></div>
      <div class="row-between" style="gap:5px">
        <input id="peerLanUrl" type="text" placeholder="http://192.168.1.50:7443" style="flex:2">
        <input id="peerPin" type="text" maxlength="7" placeholder="PIN" style="flex:1">
        <button id="btnPairPeer">Связать</button>
      </div>
      <input id="peerQrUrl" type="text" placeholder="Или вставьте QR-ссылку /pair?t=... с другого ПК">
      <div id="peerStatusMsg" class="muted hidden"></div>
      <div id="peersList" class="stack"></div>

      <!-- Inline Remote Chat List / Active Chat -->
      <div id="remoteSessionsSection" class="stack" style="margin-top:4px">
        <div class="row-between">
          <span class="muted">Чаты (LAN + локальные)</span>
          <button id="btnNewRemoteChat" class="ghost">+ Новый чат</button>
        </div>
        <div id="remoteSessionsList" class="stack"></div>
      </div>

      <div id="remoteChatBox" class="stack hidden" style="margin-top:4px">
        <div class="row-between">
          <button id="btnCloseChat" class="ghost">← Назад</button>
          <strong id="chatBoxTitle" style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Чат</strong>
          <button id="btnStopChat" class="danger-btn hidden">■ Стоп</button>
        </div>
        <select id="newChatHostSel" class="hidden"></select>
        <div id="chatBoxSteps" class="chat-box"></div>
        <div class="row-between" style="align-items:flex-end">
          <textarea id="chatBoxPrompt" rows="2" placeholder="Написать в удалённый чат…"></textarea>
          <button id="btnSendChat">Отпр.</button>
        </div>
      </div>
    </div>

    <div id="pendingCard" class="card warn-card hidden">
      <div class="row-between" style="margin-bottom:6px">
        <div style="display:flex;align-items:center;gap:6px">
          <strong style="color:var(--warn)">Ожидает подтверждения</strong>
          <span id="pendingBadge" class="pill" style="color:var(--warn);background:rgba(245,158,11,0.16)">0</span>
        </div>
        <button id="btnAllowAll" class="hidden">Разрешить всё</button>
      </div>
      <div id="pendingList" class="stack"></div>
    </div>

    <div id="changesCard" class="card hidden" style="border-color:rgba(16,185,129,0.5)">
      <div class="row-between" style="margin-bottom:6px">
        <div style="display:flex;align-items:center;gap:6px">
          <strong style="color:var(--live)">Изменённые файлы</strong>
          <span id="changesBadge" class="pill">0</span>
        </div>
        <div style="display:flex;gap:4px">
          <button id="btnRevertAll" class="danger-btn">Откатить</button>
          <button id="btnSaveAll" style="background:var(--live);color:#041A12">Сохранить всё</button>
        </div>
      </div>
      <div id="changesList" class="stack"></div>
    </div>

    <div class="card">
      <div class="row-between">
        <strong id="hostName">Antigravity Remote</strong>
        <span id="onlineBadge" class="pill">0 online</span>
      </div>
      <div id="qrBox" class="qr-box"></div>
      <div id="pinCode" class="pin">--- ---</div>
      <div class="row-between" style="margin-top:6px">
        <button class="ghost" id="btnRotate" style="flex:1">Новый PIN</button>
        <button class="ghost" id="btnCopy" style="flex:1">Копировать URL</button>
      </div>
      <div style="margin-top:8px">
        <div class="muted" style="margin-bottom:3px">LAN интерфейс</div>
        <select id="lanSelect"></select>
      </div>
    </div>

    <div class="card">
      <strong>Проверка тулов (PreToolUse)</strong>
      <div class="modes">
        <button class="ghost mode" data-m="ask-mobile">Ask Phone</button>
        <button class="ghost mode" data-m="auto-safe">Auto-Safe</button>
        <button class="ghost mode" data-m="observe">Observe</button>
      </div>
    </div>

    <div class="card stack">
      <div class="row-between">
        <strong>Cloudflare Сессии</strong>
        <span id="cfState" class="muted">LAN Only</span>
      </div>
      <select id="cfMode">
        <option value="disabled">Отключено (LAN)</option>
        <option value="edge-worker">Workers + Durable Objects</option>
        <option value="cloudflared">cloudflared Quick Tunnel</option>
      </select>
      <input id="cfUrl" type="url" placeholder="https://agy-remote.workers.dev">
      <input id="cfSecret" type="password" placeholder="Host Secret">
      <button id="btnSaveCf">Применить Cloudflare</button>
    </div>

    <div class="card">
      <strong>Устройства</strong>
      <div id="devList" class="stack" style="margin-top:6px"></div>
    </div>
  </div>

  <script>
    const vscode = acquireVsCodeApi();
    let currentUrl = '';
    let cfTouched = false;
    let lastStatus = null;
    let activeConvId = null;
    let inRemoteChat = false;
    let rpcSeq = 0;
    const rpcWaiters = new Map();

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function sendWebviewRpc(type, payload) {
      return new Promise((resolve) => {
        const reqId = 'v_' + (++rpcSeq);
        rpcWaiters.set(reqId, resolve);
        vscode.postMessage({ action: 'rpc', reqId, type, payload });
      });
    }

    function fetchWebviewImage(imgPath, convId) {
      return new Promise((resolve) => {
        const reqId = 'vi_' + (++rpcSeq);
        rpcWaiters.set(reqId, resolve);
        vscode.postMessage({ action: 'fetchImage', reqId, path: imgPath, conversationId: convId || '' });
      });
    }

    window.addEventListener('message', (ev) => {
      const msg = ev.data;
      if (msg?.type === 'status' && msg.status) render(msg.status);
      if (msg?.type === 'rpcResult' && rpcWaiters.has(msg.reqId)) {
        const fn = rpcWaiters.get(msg.reqId);
        rpcWaiters.delete(msg.reqId);
        fn(msg);
      }
      if (msg?.type === 'imageResult' && rpcWaiters.has(msg.reqId)) {
        const fn = rpcWaiters.get(msg.reqId);
        rpcWaiters.delete(msg.reqId);
        fn(msg);
      }
      if (msg?.type === 'peersDiscovered') {
        const box = document.getElementById('discoveredBox');
        const list = msg.discovered || [];
        box.classList.remove('hidden');
        box.innerHTML = list.length
          ? list.map((m) =>
              '<div class="row-between"><span>💻 ' + esc(m.machineName) + ' <span class="muted">(' + esc(m.lanUrl) + ')</span></span>' +
              '<button class="ghost" data-pick-url="' + esc(m.lanUrl) + '">Выбрать</button></div>'
            ).join('')
          : '<span class="muted">В локальной сети других Bridge не найдено.</span>';
        box.querySelectorAll('[data-pick-url]').forEach((b) => {
          b.onclick = () => {
            document.getElementById('peerLanUrl').value = b.dataset.pickUrl;
            document.getElementById('peerPin').focus();
          };
        });
      }
      if (msg?.type === 'peerPairResult') {
        const el = document.getElementById('peerStatusMsg');
        el.classList.remove('hidden');
        el.textContent = msg.ok ? 'Подключено: ' + (msg.peer?.machineName || 'LAN ПК') : (msg.error || 'Ошибка сопряжения');
        if (msg.ok) {
          document.getElementById('peerPin').value = '';
          document.getElementById('peerQrUrl').value = '';
        }
      }
    });

    async function refreshOpenRemoteChat() {
      if (!inRemoteChat || !activeConvId) return;
      const res = await sendWebviewRpc('session.detail', { conversationId: activeConvId, maxSteps: 60 });
      const d = res?.payload?.detail;
      if (!d) return;
      document.getElementById('chatBoxTitle').textContent = (d.summary?.isRemotePeer ? '💻 ' + d.summary.hostName + ' · ' : '') + (d.summary?.title || activeConvId);
      document.getElementById('btnStopChat').classList.toggle('hidden', d.summary?.status !== 'working');
      const box = document.getElementById('chatBoxSteps');
      const steps = (d.steps || []).filter((s) => s.role !== 'tool_result');
      box.innerHTML = steps.map((s) => {
        const mediaHtml = (s.media || []).map((m) => '<img class="bubble-img" data-vimg="' + esc(m.path || m.uri) + '" alt="' + esc(m.fileName || '') + '">').join('');
        if (s.role === 'user') return '<div class="bubble-u">' + mediaHtml + esc(s.content || '') + '</div>';
        return '<div class="bubble-a">' + mediaHtml + esc(s.content || (s.toolCalls || []).map((t) => t.summary).join('\\n')) + '</div>';
      }).join('') || '<span class="muted">Пусто</span>';
      box.querySelectorAll('img[data-vimg]').forEach((imgEl) => {
        fetchWebviewImage(imgEl.dataset.vimg, activeConvId).then((r) => {
          if (r?.ok && r.base64Data) imgEl.src = 'data:' + (r.mimeType || 'image/png') + ';base64,' + r.base64Data;
        });
      });
      box.scrollTop = box.scrollHeight;
    }

    function openRemoteChat(convId) {
      activeConvId = convId;
      inRemoteChat = true;
      document.getElementById('remoteSessionsSection').classList.add('hidden');
      document.getElementById('remoteChatBox').classList.remove('hidden');
      document.getElementById('newChatHostSel').classList.add('hidden');
      document.getElementById('chatBoxSteps').innerHTML = '<span class="muted">Загрузка…</span>';
      void refreshOpenRemoteChat();
    }

    function render(st) {
      lastStatus = st;
      document.getElementById('hostName').textContent = st.machineName + ' :' + st.port;

      const peers = st.lanPeers || [];
      const pListEl = document.getElementById('peersList');
      pListEl.innerHTML = peers.length
        ? peers.map((p) =>
            '<div class="row-between"><span>' + (p.status === 'connected' ? '🟢 ' : '⚪ ') + esc(p.machineName) +
            ' <span class="muted">(' + (p.sessionCount || 0) + ' чат.)</span></span>' +
            '<button class="danger-btn" data-rm-peer="' + esc(p.peerId) + '">X</button></div>'
          ).join('')
        : '<span class="muted">Нет подключённых LAN-машин.</span>';
      pListEl.querySelectorAll('[data-rm-peer]').forEach((b) => {
        b.onclick = () => vscode.postMessage({ action: 'removePeer', peerId: b.dataset.rmPeer });
      });

      const sessEl = document.getElementById('remoteSessionsList');
      const allSessions = (st.sessions || []).slice(0, 12);
      sessEl.innerHTML = allSessions.length
        ? allSessions.map((s) =>
            '<button class="sess-btn" data-open-s="' + esc(s.id) + '">' +
            '<div class="row-between"><strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(s.title || s.id) + '</strong>' +
            (s.isRemotePeer ? '<span class="host-tag">💻 ' + esc(s.hostName) + '</span>' : '<span class="muted">лок.</span>') +
            '</div><span class="muted">' + esc(s.status || 'idle') + (s.workspaceName ? ' · ' + esc(s.workspaceName) : '') + '</span></button>'
          ).join('')
        : '<span class="muted">Сессий нет</span>';
      sessEl.querySelectorAll('[data-open-s]').forEach((b) => {
        b.onclick = () => openRemoteChat(b.dataset.openS);
      });
      if (inRemoteChat && activeConvId) {
        void refreshOpenRemoteChat();
      }
      document.getElementById('onlineBadge').textContent = st.connectedClients.total + ' online';
      document.getElementById('pinCode').textContent = st.pairing.formattedPin;
      if (st.pairing.pairingUrl !== currentUrl) {
        currentUrl = st.pairing.pairingUrl;
        document.getElementById('qrBox').innerHTML = st.pairing.qrSvg;
      }

      const sel = document.getElementById('lanSelect');
      sel.innerHTML = (st.lanInterfaces || []).map((i) =>
        '<option value="' + esc(i.address) + '" ' + (i.address === st.lanIp ? 'selected' : '') + '>' + esc(i.address) + ' (' + esc(i.interface) + ')</option>'
      ).join('');

      document.querySelectorAll('.mode').forEach((b) => {
        b.classList.toggle('active', b.dataset.m === st.settings.approvalMode);
      });

      document.getElementById('cfState').textContent = st.cloudflare.status === 'connected' ? 'CF Connected' : 'LAN Only';
      if (!cfTouched) {
        document.getElementById('cfMode').value = st.settings.cloudflareMode || 'disabled';
        document.getElementById('cfUrl').value = st.settings.cloudflareEdgeUrl || '';
        document.getElementById('cfSecret').value = st.settings.cloudflareEdgeSecret || '';
      }

      const pending = st.pendingApprovals || [];
      const pCard = document.getElementById('pendingCard');
      if (pending.length > 0) {
        pCard.classList.remove('hidden');
        document.getElementById('pendingBadge').textContent = String(pending.length);
        const allowAllBtn = document.getElementById('btnAllowAll');
        allowAllBtn.classList.toggle('hidden', pending.length <= 1);
        allowAllBtn.textContent = 'Разрешить всё (' + pending.length + ')';
        const pList = document.getElementById('pendingList');
        pList.innerHTML = pending.map((a) =>
          '<div class="row-between"><div><strong>' + esc(a.toolName) + '</strong><div class="muted">' + esc(a.summary) + '</div></div>' +
          '<div style="display:flex;gap:4px"><button class="danger-btn" data-apr="' + esc(a.id) + '" data-dec="deny">Deny</button>' +
          '<button data-apr="' + esc(a.id) + '" data-dec="allow">Allow</button></div></div>'
        ).join('');
        pList.querySelectorAll('button[data-apr]').forEach((b) => {
          b.onclick = () => vscode.postMessage({ action: 'decideApproval', id: b.dataset.apr, decision: b.dataset.dec });
        });
      } else {
        pCard.classList.add('hidden');
      }

      const changes = st.pendingChanges || [];
      const cCard = document.getElementById('changesCard');
      if (changes.length > 0) {
        cCard.classList.remove('hidden');
        document.getElementById('changesBadge').textContent = String(changes.length);
        const cList = document.getElementById('changesList');
        cList.innerHTML = changes.map((f) =>
          '<div class="row-between"><div style="min-width:0;flex:1"><strong style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(f.path) + '</strong>' +
          '<div class="muted">' + esc(f.status) + ' • +' + Number(f.additions || 0) + ' -' + Number(f.deletions || 0) + '</div></div>' +
          '<div style="display:flex;gap:4px"><button class="danger-btn" data-revf="' + esc(f.path) + '">Откатить</button>' +
          '<button class="ghost" data-savf="' + esc(f.path) + '">ОК</button></div></div>'
        ).join('');
        cList.querySelectorAll('button[data-revf]').forEach((b) => {
          b.onclick = () => vscode.postMessage({ action: 'revertChanges', paths: [b.dataset.revf] });
        });
        cList.querySelectorAll('button[data-savf]').forEach((b) => {
          b.onclick = () => vscode.postMessage({ action: 'saveChanges', paths: [b.dataset.savf] });
        });
      } else {
        cCard.classList.add('hidden');
      }

      const devBox = document.getElementById('devList');
      devBox.innerHTML = (st.pairedDevices || []).length
        ? st.pairedDevices.map((d) =>
            '<div class="row-between"><span class="muted">' + esc(d.name) + ' (' + esc(d.platform) + ')</span><button class="ghost" data-rev="' + esc(d.id) + '">X</button></div>'
          ).join('')
        : '<span class="muted">Сканируйте QR-код с телефона</span>';

      devBox.querySelectorAll('button[data-rev]').forEach((b) => {
        b.onclick = () => vscode.postMessage({ action: 'revokeDevice', deviceId: b.dataset.rev });
      });
    }

    document.getElementById('btnDiscoverPeers').onclick = () => {
      vscode.postMessage({ action: 'discoverPeers' });
    };
    document.getElementById('btnPairPeer').onclick = () => {
      vscode.postMessage({
        action: 'pairPeer',
        lanUrl: document.getElementById('peerLanUrl').value.trim(),
        pin: document.getElementById('peerPin').value.trim(),
        pairingInput: document.getElementById('peerQrUrl').value.trim(),
      });
    };
    document.getElementById('btnNewRemoteChat').onclick = () => {
      activeConvId = null;
      inRemoteChat = true;
      document.getElementById('remoteSessionsSection').classList.add('hidden');
      document.getElementById('remoteChatBox').classList.remove('hidden');
      document.getElementById('chatBoxTitle').textContent = 'Новый Турбо-чат';
      document.getElementById('btnStopChat').classList.add('hidden');
      document.getElementById('chatBoxSteps').innerHTML = '<span class="muted">Выберите машину и напишите промпт.</span>';
      const sel = document.getElementById('newChatHostSel');
      const peers = (lastStatus?.lanPeers || []).filter((p) => p.status === 'connected');
      sel.innerHTML = '<option value="">Этот ПК (' + esc(lastStatus?.machineName || 'Local') + ')</option>' +
        peers.map((p) => '<option value="' + esc(p.peerId) + '">💻 ' + esc(p.machineName) + '</option>').join('');
      sel.classList.remove('hidden');
    };
    document.getElementById('btnCloseChat').onclick = () => {
      inRemoteChat = false;
      activeConvId = null;
      document.getElementById('remoteChatBox').classList.add('hidden');
      document.getElementById('remoteSessionsSection').classList.remove('hidden');
    };
    document.getElementById('btnStopChat').onclick = async () => {
      if (!activeConvId) return;
      await sendWebviewRpc('chat.stop', { conversationId: activeConvId });
      void refreshOpenRemoteChat();
    };
    document.getElementById('btnSendChat').onclick = async () => {
      const inp = document.getElementById('chatBoxPrompt');
      const prompt = inp.value.trim();
      if (!prompt) return;
      inp.value = '';
      if (activeConvId) {
        await sendWebviewRpc('chat.send', { conversationId: activeConvId, prompt });
        void refreshOpenRemoteChat();
      } else {
        const peerId = document.getElementById('newChatHostSel').value || '';
        const res = await sendWebviewRpc('chat.new', { prompt, ...(peerId ? { peerId } : {}), turbo: true });
        if (res?.payload?.conversationId) openRemoteChat(res.payload.conversationId);
      }
    };

    document.getElementById('btnRotate').onclick = () => vscode.postMessage({ action: 'rotatePin' });
    document.getElementById('btnAllowAll').onclick = () =>
      vscode.postMessage({ action: 'decideApproval', all: true, decision: 'allow' });
    document.getElementById('btnSaveAll').onclick = () => vscode.postMessage({ action: 'saveChanges' });
    document.getElementById('btnRevertAll').onclick = () =>
      vscode.postMessage({ action: 'revertChanges', all: true });
    document.getElementById('btnCopy').onclick = () => vscode.postMessage({ action: 'copyUrl', url: currentUrl });
    document.getElementById('lanSelect').onchange = (e) =>
      vscode.postMessage({ action: 'updateSettings', settings: { preferredLanIp: e.target.value } });

    document.querySelectorAll('.mode').forEach((b) => {
      b.onclick = () => vscode.postMessage({ action: 'updateSettings', settings: { approvalMode: b.dataset.m } });
    });

    ['cfMode', 'cfUrl', 'cfSecret'].forEach((id) => {
      document.getElementById(id).oninput = () => { cfTouched = true; };
    });

    document.getElementById('btnSaveCf').onclick = () => {
      cfTouched = false;
      vscode.postMessage({
        action: 'updateSettings',
        settings: {
          cloudflareMode: document.getElementById('cfMode').value,
          cloudflareEdgeUrl: document.getElementById('cfUrl').value,
          cloudflareEdgeSecret: document.getElementById('cfSecret').value,
        },
      });
    };

    vscode.postMessage({ action: 'ready' });
  </script>
</body>
</html>`;
  }
}

