(() => {
  const STORAGE_KEY = 'agy_remote_session_v1';
  const $ = (id) => document.getElementById(id);

  const state = {
    auth: loadSavedAuth(),
    ws: null,
    reconnectTimer: null,
    sessions: [],
    activeConvId: null,
    activeSummary: null,
    steps: [],
    pendingApprovals: [],
    pendingChanges: [],
    changesExpanded: false,
    approvalMode: 'ask-mobile',
    latencyMs: null,
    pingSentAt: 0,
    lastInboundAt: 0,
    lastVibrateAt: 0,
    outboundQueue: [],
    availableModels: [],
    selectedModel: '',
    newChatTurbo: true,
    pendingQuestions: [],
    questionSelections: {},
    liveStream: null,
    schedules: [],
    envInfo: null,
    hostTelemetry: null,
    artifacts: [],
    lanPeers: [],
    newChatPeerId: '',
  };

  const imageWaiters = new Map();
  const artifactWaiters = new Map();
  const imageUrlCache = new Map();
  const pendingRevokeUrls = new Set();
  const MAX_IMAGE_URL_CACHE = 64;
  const imageInFlight = new Map();
  const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|heic|heif|svg)(?:[?#].*)?$/i;
  const USER_IMG_PATH_RE = /(?:^|:\s*|`|\()((?:file:\/\/)?(?:\/[^\s`)\]]+|\.antigravity-uploads\/[^\s`)\]]+)\.(?:png|jpe?g|webp|gif|bmp|heic|heif|svg))(?=`|\s|$|\))/gim;

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  function loadSavedAuth() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    } catch {
      return null;
    }
  }

  function saveAuth(data) {
    state.auth = data;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  }

  function toast(msg) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    $('toastBox').appendChild(el);
    setTimeout(() => el.remove(), 2600);
  }

  function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function formatTokenLimit(n) {
    const val = Number(n);
    if (!Number.isFinite(val) || val <= 0) return '0';
    if (val >= 1_000_000) return `${+(val / 1_000_000).toFixed(1)}M`;
    if (val >= 1000) return `${Math.round(val / 1000)}k`;
    return String(Math.round(val));
  }

  function computeContextStats(summary) {
    const tok = summary?.tokens && typeof summary.tokens === 'object' ? summary.tokens : {};
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const ctxTok = num(tok.contextTokens);
    const ctxLimit = num(tok.contextLimit) || 1_000_000;
    const input = num(tok.input);
    const output = num(tok.output);
    const cacheRead = num(tok.cacheRead);
    const ratio = ctxLimit > 0 ? ctxTok / ctxLimit : 0;
    const pct = Math.max(0, Math.round(ratio * 100));
    const barPct = Math.max(0, Math.min(100, pct));
    const tone = ratio > 0.75 ? 'ctx-danger' : ratio >= 0.65 ? 'ctx-warn' : '';
    return { ctxTok, ctxLimit, input, output, cacheRead, ratio, pct, barPct, tone };
  }

  // Handle QR auto-pair token in query string (?pairToken=...)
  async function boot() {
    const params = new URLSearchParams(location.search);
    const qrToken = params.get('t') || params.get('pairToken');
    const sessionId = params.get('s') || '';

    if (qrToken) {
      history.replaceState({}, '', '/app' + (sessionId ? `?s=${encodeURIComponent(sessionId)}` : ''));
      const ok = await performPair({ token: qrToken, sessionId });
      if (ok) {
        showCockpit();
        connectWs();
        return;
      }
    }

    if (state.auth?.deviceToken) {
      showCockpit();
      connectWs();
    } else {
      showPairView();
    }
  }

  function showPairView() {
    $('pairView').classList.remove('hidden');
    $('cockpitView').classList.add('hidden');
  }

  function showCockpit() {
    $('pairView').classList.add('hidden');
    $('cockpitView').classList.remove('hidden');
    if (state.auth?.machineName) {
      $('hostTitle').textContent = state.auth.machineName;
    }
  }

  async function performPair({ token = '', pin = '', sessionId = '' }) {
    const deviceName = $('deviceNameInput')?.value.trim() || navigator.platform || 'Mobile Browser';
    try {
      const res = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, pin, sessionId, deviceName, platform: 'pwa' }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        showError(data.error || 'Неверный код привязки');
        return false;
      }
      saveAuth({
        deviceToken: data.deviceToken,
        deviceId: data.deviceId,
        machineId: data.machineId,
        machineName: data.machineName,
        sessionId: data.sessionId || sessionId,
      });
      return true;
    } catch (err) {
      showError(err.message);
      return false;
    }
  }

  function showError(msg) {
    const box = $('pairError');
    box.textContent = msg;
    box.classList.remove('hidden');
  }

  $('pairForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('pairError').classList.add('hidden');
    const pin = $('pinInput').value.trim();
    if (await performPair({ pin })) {
      showCockpit();
      connectWs();
    }
  });

  // Tabs
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${target}`));
      if (target === 'workspace') sendRpc('workspace.status', {});
      if (target === 'env') refreshEnvTab();
    });
  });

  function switchTab(name) {
    const btn = document.querySelector(`.tab[data-tab="${name}"]`);
    if (btn) btn.click();
  }

  // WebSocket Connection
  function connectWs() {
    if (!state.auth?.deviceToken) return;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.ws && (state.ws.readyState === WebSocket.CONNECTING || state.ws.readyState === WebSocket.OPEN)) {
      const prev = state.ws;
      state.ws = null;
      try {
        prev.close();
      } catch {}
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const sessionParam = state.auth.sessionId ? `&sessionId=${encodeURIComponent(state.auth.sessionId)}` : '';
    const wsUrl = `${proto}//${location.host}/ws?token=${encodeURIComponent(state.auth.deviceToken)}${sessionParam}`;

    setConnIndicator('warn', 'Подключение…');
    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    ws.addEventListener('open', () => {
      if (state.ws !== ws) return;
      state.lastInboundAt = Date.now();
      setConnIndicator('live', location.hostname.endsWith('.workers.dev') ? 'CF EDGE • Online' : 'LAN • Online');
      sendRpc('sessions.list', {});
      sendRpc('workspace.status', {});
      if (state.activeConvId) {
        sendRpc('session.detail', { conversationId: state.activeConvId });
      }
      state.pingSentAt = Date.now();
      sendRpc('client.ping', {});
      while (state.outboundQueue.length > 0 && ws.readyState === WebSocket.OPEN) {
        const item = state.outboundQueue.shift();
        sendRpc(item.type, item.payload);
      }
    });

    ws.addEventListener('message', (ev) => {
      if (state.ws !== ws) return;
      state.lastInboundAt = Date.now();
      let env;
      try {
        env = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleEnvelope(env);
    });

    ws.addEventListener('close', (ev) => {
      if (state.ws !== ws) return;
      state.ws = null;
      if (ev.code === 4001) {
        localStorage.removeItem(STORAGE_KEY);
        state.auth = null;
        showPairView();
        return;
      }
      setConnIndicator('off', 'Переподключение…');
      state.reconnectTimer = setTimeout(connectWs, 2500);
    });
  }

  function setConnIndicator(kind, text) {
    const dot = $('connDot');
    dot.className = 'dot ' + (kind === 'live' ? 'dot-live' : kind === 'warn' ? 'dot-warn' : 'dot-off');
    $('connMeta').textContent = text;
  }

  function sendRpc(type, payload = {}, customReqId = '') {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      if (type === 'chat.send' || type === 'chat.new') {
        state.outboundQueue.push({ type, payload });
        if (!state.ws || state.ws.readyState === WebSocket.CLOSED) {
          connectWs();
        }
      }
      return '';
    }
    const reqId = customReqId || `req_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    state.ws.send(
      JSON.stringify({
        v: 'arp.v1',
        type,
        reqId,
        ts: Date.now(),
        payload,
      }),
    );
    return reqId;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.auth?.deviceToken) {
      if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
        connectWs();
      } else {
        state.pingSentAt = Date.now();
        sendRpc('client.ping', {});
      }
    }
  });

  function handleEnvelope(env) {
    const p = env.payload || {};
    switch (env.type) {
      case 'server.hello':
      case 'host.snapshot': {
        if (p.machineName) $('hostTitle').textContent = p.machineName;
        if (p.approvalMode) updateModeLabel(p.approvalMode);
        if (Array.isArray(p.availableModels)) {
          state.availableModels = p.availableModels;
          state.selectedModel = p.defaultModel || p.resolvedDefaultModel || state.selectedModel;
          renderModelsSelect();
        }
        if (Array.isArray(p.sessions)) {
          state.sessions = p.sessions;
          syncActiveSummaryFromSessions();
          renderSessions();
          updateChatHeaderControls();
        }
        if (Array.isArray(p.lanPeers)) {
          state.lanPeers = p.lanPeers;
          renderPeerHostSelect();
        }
        if (Array.isArray(p.pendingQuestions)) {
          state.pendingQuestions = p.pendingQuestions;
          renderQuestionSheet();
        }
        if (Array.isArray(p.schedules)) {
          state.schedules = p.schedules;
          renderSchedulesList();
        }
        if (Array.isArray(p.pendingApprovals)) {
          state.pendingApprovals = p.pendingApprovals;
          renderApprovalSheet();
        }
        if (Array.isArray(p.pendingChanges)) {
          state.pendingChanges = p.pendingChanges;
          renderPendingChanges();
        }
        break;
      }
      case 'server.pong': {
        if (state.pingSentAt) {
          state.latencyMs = Date.now() - state.pingSentAt;
          const modeTag = location.hostname.includes('workers.dev') || location.hostname.includes('trycloudflare') ? 'CF' : 'LAN';
          setConnIndicator('live', `${modeTag} • ${state.latencyMs}ms`);
        }
        break;
      }
      case 'sessions.list.result':
      case 'sessions.updated': {
        state.sessions = p.sessions || [];
        syncActiveSummaryFromSessions();
        renderSessions();
        updateChatHeaderControls();
        break;
      }
      case 'peers.updated':
      case 'peers.list.result': {
        if (Array.isArray(p.peers)) {
          state.lanPeers = p.peers;
          renderPeerHostSelect();
        }
        break;
      }
      case 'session.detail.result': {
        if (p.detail) {
          const prevConvId = state.activeConvId;
          state.activeConvId = p.detail.summary.id;
          syncSummaryToState(p.detail.summary);
          state.steps = p.detail.steps || [];
          state.artifacts = p.detail.artifacts || [];
          state.liveStream = null;
          if (p.detail.summary.model) state.selectedModel = p.detail.summary.model;
          $('chatHeader').textContent = `${p.detail.summary.title} (${p.detail.summary.status})`;
          renderModelsSelect();
          updateChatHeaderControls(p.detail.summary);
          renderArtifactsBar();
          renderSteps(true);
          if (prevConvId !== state.activeConvId) {
            flushRevocableImageUrls();
          }
        }
        break;
      }
      case 'session.image.result': {
        const w = env.reqId ? imageWaiters.get(env.reqId) : null;
        if (w) {
          imageWaiters.delete(env.reqId);
          w.resolve(p);
        }
        break;
      }
      case 'session.artifact.result': {
        const w = env.reqId ? artifactWaiters.get(env.reqId) : null;
        if (w) {
          artifactWaiters.delete(env.reqId);
          w.resolve(p.artifact || null);
        }
        break;
      }
      case 'session.steps_delta': {
        if (p.conversationId === state.activeConvId && Array.isArray(p.steps)) {
          state.liveStream = null;
          const stepKey = (s) => Number.isFinite(s.seq) ? s.seq : s.stepIndex;
          const byKey = new Map(
            state.steps.filter((s) => s.stepIndex !== 999999).map((s) => [stepKey(s), s]),
          );
          for (const st of p.steps) byKey.set(stepKey(st), st);
          state.steps = [...byKey.values()].sort((a, b) => stepKey(a) - stepKey(b));
          if (p.summary) syncSummaryToState(p.summary);
          $('chatHeader').textContent = `${p.summary?.title || state.activeConvId} (${p.summary?.status || 'live'})`;
          updateChatHeaderControls(p.summary);
          renderSteps(true);
        }
        break;
      }
      case 'session.stream_chunk': {
        if (p.conversationId === state.activeConvId && p.text) {
          if (!state.liveStream) state.liveStream = { thinking: '', message: '', tool: '' };
          if (p.kind === 'thought') state.liveStream.thinking += p.text;
          else if (p.kind === 'message') state.liveStream.message += p.text;
          else if (p.kind === 'tool') state.liveStream.tool = p.text;
          renderSteps(true);
        }
        break;
      }
      case 'workspace.search_files.result': {
        renderMentionHints(p.files || []);
        break;
      }
      case 'question.requested': {
        state.pendingQuestions = state.pendingQuestions.filter((q) => q.id !== p.id);
        state.pendingQuestions.push(p);
        renderQuestionSheet();
        break;
      }
      case 'question.resolved': {
        state.pendingQuestions = state.pendingQuestions.filter((q) => q.id !== p.id);
        renderQuestionSheet();
        break;
      }
      case 'models.list.result': {
        if (Array.isArray(p.models)) {
          state.availableModels = p.models;
          renderModelsSelect();
        }
        break;
      }
      case 'host.telemetry.result': {
        state.hostTelemetry = p;
        renderHostTelemetry();
        break;
      }
      case 'env.list.result': {
        state.envInfo = p;
        renderEnvList();
        break;
      }
      case 'schedules.list.result':
      case 'schedules.updated':
      case 'schedules.create.result':
      case 'schedules.toggle.result':
      case 'schedules.delete.result':
      case 'schedules.run.result': {
        if (Array.isArray(p.schedules)) {
          state.schedules = p.schedules;
          renderSchedulesList();
        }
        break;
      }
      case 'chat.send.result': {
        toast(p.delivery === 'queued' ? 'Поставлено в очередь агента' : 'Отправлено в Antigravity');
        if (p.conversationId && !state.activeConvId) {
          openSession(p.conversationId);
        }
        break;
      }
      case 'session.handoff.result': {
        if (p.ok && p.targetConversationId) {
          $('contextModal')?.classList.add('hidden');
          state.activeConvId = p.targetConversationId;
          state.activeSummary = null;
          state.steps = [];
          state.artifacts = [];
          state.liveStream = null;
          updateChatHeaderControls(null);
          renderArtifactsBar();
          renderSteps();
          sendRpc('sessions.list', {});
          sendRpc('session.detail', { conversationId: p.targetConversationId });
          toast('Открыт новый чат с саммари');
        } else {
          toast(p.error || p.message || 'Не удалось создать чат с саммари');
        }
        break;
      }
      case 'chat.stop.result': {
        toast('Сессия остановлена');
        break;
      }
      case 'session.stopped': {
        const stoppedId = p.conversationId || '*';
        state.sessions = state.sessions.map((s) =>
          stoppedId === '*' || s.id === stoppedId ? { ...s, status: 'idle', lastActivity: 'Stopped' } : s,
        );
        if (state.activeSummary && (stoppedId === '*' || state.activeSummary.id === stoppedId)) {
          state.activeSummary = { ...state.activeSummary, status: 'idle', lastActivity: 'Stopped' };
        }
        renderSessions();
        if (stoppedId === '*' || stoppedId === state.activeConvId) {
          const cur = getActiveSummary();
          if (cur) {
            $('chatHeader').textContent = `${cur.title} (idle)`;
          }
          updateChatHeaderControls(cur);
        }
        break;
      }
      case 'approval.requested': {
        state.pendingApprovals = state.pendingApprovals.filter((a) => a.id !== p.id);
        state.pendingApprovals.push(p);
        const now = Date.now();
        if (navigator.vibrate && now - state.lastVibrateAt > 1500) {
          state.lastVibrateAt = now;
          navigator.vibrate(80);
        }
        renderApprovalSheet();
        break;
      }
      case 'approval.resolved': {
        state.pendingApprovals = state.pendingApprovals.filter((a) => a.id !== p.id);
        renderApprovalSheet();
        break;
      }
      case 'changes.updated':
      case 'changes.list.result':
      case 'changes.save_all.result':
      case 'changes.revert.result': {
        if (Array.isArray(p.files)) {
          state.pendingChanges = p.files;
          renderPendingChanges();
        }
        break;
      }
      case 'settings.updated': {
        if (p.approvalMode) updateModeLabel(p.approvalMode);
        break;
      }
      case 'workspace.status.result': {
        renderWorkspace(p);
        break;
      }
      case 'workspace.diff.result': {
        renderDiff(p);
        break;
      }
      case 'terminal.exec.result': {
        const prefix = `$ ${p.command || ''}\n`;
        $('termOutput').textContent = `${prefix}${p.output || '(пусто)'}\n[exit ${p.exitCode} • ${p.durationMs}ms]`;
        break;
      }
      case 'error': {
        if (env.reqId && imageWaiters.has(env.reqId)) {
          const w = imageWaiters.get(env.reqId);
          imageWaiters.delete(env.reqId);
          w.resolve(null);
        }
        if (env.reqId && artifactWaiters.has(env.reqId)) {
          const w = artifactWaiters.get(env.reqId);
          artifactWaiters.delete(env.reqId);
          w.resolve(null);
        }
        toast(p.message || 'Ошибка запроса');
        break;
      }
    }
  }

  function updateModeLabel(mode) {
    state.approvalMode = mode;
    const labels = {
      'ask-mobile': 'Ask Phone',
      'auto-safe': 'Auto-Safe',
      observe: 'Observe',
      turbo: 'Turbo',
    };
    $('approvalModeBtn').textContent = labels[mode] || mode;
  }

  $('approvalModeBtn').addEventListener('click', () => {
    const order = ['ask-mobile', 'auto-safe', 'observe', 'turbo'];
    const next = order[(order.indexOf(state.approvalMode) + 1) % order.length];
    sendRpc('settings.set', { approvalMode: next });
  });

  function renderModelsSelect() {
    const sel = $('modelSelect');
    if (!sel) return;
    const opts = ['<option value="">Модель: Авто</option>']
      .concat(
        state.availableModels.map(
          (m) => `<option value="${esc(m.id)}">${esc(m.label || m.id)}</option>`,
        ),
      )
      .join('');
    sel.innerHTML = opts;
    if (state.selectedModel) sel.value = state.selectedModel;
  }

  $('modelSelect')?.addEventListener('change', (e) => {
    const model = e.target.value || '';
    state.selectedModel = model;
    if (state.activeConvId) {
      sendRpc('session.set_model', { conversationId: state.activeConvId, model });
    } else {
      sendRpc('settings.set', { defaultModel: model });
    }
    toast(`Модель: ${model || 'Авто'}`);
  });

  $('turboToggleBtn')?.addEventListener('click', () => {
    state.newChatTurbo = !state.newChatTurbo;
    const btn = $('turboToggleBtn');
    if (btn) {
      btn.textContent = state.newChatTurbo ? '⚡ Турбо' : '🛡 Обычный';
      btn.classList.toggle('chip-live', state.newChatTurbo);
    }
  });

  $('stopAgentBtn')?.addEventListener('click', () => {
    if (!state.activeConvId) return;
    sendRpc('chat.stop', { conversationId: state.activeConvId });
    toast('Остановка агента…');
  });

  function renderPeerHostSelect() {
    const sel = $('peerHostSelect');
    if (!sel) return;
    const onlinePeers = (state.lanPeers || []).filter((p) => p.status === 'connected');
    if (!onlinePeers.length || state.activeConvId) {
      sel.classList.add('hidden');
      return;
    }
    sel.classList.remove('hidden');
    sel.innerHTML = [
      `<option value="">Этот ПК</option>`,
      ...onlinePeers.map((p) => `<option value="${esc(p.peerId)}">💻 ${esc(p.machineName)}</option>`),
    ].join('');
    sel.value = onlinePeers.some((p) => p.peerId === state.newChatPeerId) ? state.newChatPeerId : '';
  }

  $('peerHostSelect')?.addEventListener('change', (e) => {
    state.newChatPeerId = e.target.value || '';
  });

  function getPeerIdFromConv(convId) {
    const s = String(convId || '');
    if (!s.startsWith('peer:')) return '';
    const rest = s.slice(5);
    const idx = rest.indexOf(':');
    return idx > 0 ? rest.slice(0, idx) : '';
  }

  function syncSummaryToState(summary) {
    if (!summary || typeof summary !== 'object') return;
    const targetId = summary.id || state.activeConvId;
    if (!targetId) return;
    const normalized = summary.id ? summary : { ...summary, id: targetId };
    if (targetId === state.activeConvId) {
      state.activeSummary = normalized;
    }
    const idx = state.sessions.findIndex((s) => s.id === targetId);
    if (idx >= 0) {
      state.sessions = state.sessions.map((s, i) => (i === idx ? { ...s, ...normalized } : s));
    }
  }

  function syncActiveSummaryFromSessions() {
    if (!state.activeConvId) return;
    const found = state.sessions.find((s) => s.id === state.activeConvId);
    if (!found) return;
    const prev =
      state.activeSummary && state.activeSummary.id === state.activeConvId
        ? state.activeSummary
        : null;
    const next = { ...found };
    if (!next.model && prev?.model) {
      next.model = prev.model;
    }
    state.activeSummary = next;
  }

  function getActiveSummary() {
    if (!state.activeConvId) return null;
    if (state.activeSummary?.id === state.activeConvId) {
      return state.activeSummary;
    }
    return state.sessions.find((s) => s.id === state.activeConvId) || null;
  }

  function updateChatHeaderControls(explicitSummary) {
    const cur = explicitSummary !== undefined ? explicitSummary : getActiveSummary();
    if (explicitSummary && explicitSummary.id === state.activeConvId) {
      state.activeSummary = explicitSummary;
    }
    const stopBtn = $('stopAgentBtn');
    if (stopBtn) {
      stopBtn.classList.toggle('hidden', cur?.status !== 'working');
    }
    const turboBtn = $('turboToggleBtn');
    if (turboBtn) {
      turboBtn.classList.toggle('hidden', Boolean(state.activeConvId));
    }
    renderPeerHostSelect();
    const tokBadge = $('tokenBadge');
    const tokText = $('tokenBadgeText');
    const barFill = $('contextBarFill');
    if (tokBadge) {
      const stats = computeContextStats(cur);
      if (state.activeConvId && stats.ctxTok > 0) {
        const label = `${formatTokenLimit(stats.ctxTok)} / ${formatTokenLimit(stats.ctxLimit)} · ${stats.pct}%`;
        if (tokText) tokText.textContent = label;
        else tokBadge.textContent = label;
        tokBadge.classList.remove('hidden', 'ctx-warn', 'ctx-danger');
        if (stats.tone) tokBadge.classList.add(stats.tone);
        if (barFill) {
          barFill.style.width = `${stats.barPct}%`;
          barFill.classList.remove('ctx-warn', 'ctx-danger');
          if (stats.tone) barFill.classList.add(stats.tone);
        }
      } else {
        tokBadge.classList.add('hidden');
        tokBadge.classList.remove('ctx-warn', 'ctx-danger');
        if (barFill) {
          barFill.style.width = '0%';
          barFill.classList.remove('ctx-warn', 'ctx-danger');
        }
      }
    }
  }

  function openContextModal() {
    if (!state.activeConvId) return;
    const modal = $('contextModal');
    const statsEl = $('contextStats');
    const warnEl = $('contextWarnBox');
    if (!modal || !statsEl) return;
    const stats = computeContextStats(getActiveSummary());
    const fmt = (n) => esc((Number.isFinite(Number(n)) ? Math.round(Number(n)) : 0).toLocaleString('ru-RU'));
    statsEl.innerHTML =
      `<div class="context-stats-grid">` +
      `<span class="context-stat-label">Контекст</span><span class="context-stat-val">${fmt(stats.ctxTok)} / ${fmt(stats.ctxLimit)}</span>` +
      `<span class="context-stat-label">Заполнение</span><span class="context-stat-val">${esc(stats.pct)}%</span>` +
      `<span class="context-stat-label">Input</span><span class="context-stat-val">${fmt(stats.input)}</span>` +
      `<span class="context-stat-label">Output</span><span class="context-stat-val">${fmt(stats.output)}</span>` +
      `<span class="context-stat-label">Cache Read</span><span class="context-stat-val">${fmt(stats.cacheRead)}</span>` +
      `</div>` +
      `<span class="ctx-bar context-progress-lg"><span class="ctx-bar-fill${stats.tone ? ` ${esc(stats.tone)}` : ''}" style="width:${esc(stats.barPct)}%"></span></span>`;
    if (warnEl) {
      if (stats.ratio > 0.75) {
        warnEl.textContent = 'Контекст заполнен более чем на 75%. Рекомендуется сжать историю (/compact) или продолжить в новом чате с саммари.';
        warnEl.classList.remove('hidden');
      } else {
        warnEl.textContent = '';
        warnEl.classList.add('hidden');
      }
    }
    modal.classList.remove('hidden');
  }

  $('tokenBadge')?.addEventListener('click', openContextModal);
  $('contextCloseBtn')?.addEventListener('click', () => $('contextModal')?.classList.add('hidden'));
  $('contextModal')?.addEventListener('click', (e) => {
    if (e.target === $('contextModal')) $('contextModal').classList.add('hidden');
  });
  $('ctxCompactBtn')?.addEventListener('click', () => {
    if (!state.activeConvId) return;
    $('contextModal')?.classList.add('hidden');
    state.steps.push({ stepIndex: 999999, role: 'user', content: '/compact' });
    renderSteps(true);
    sendRpc('chat.send', { conversationId: state.activeConvId, prompt: '/compact' });
  });
  $('ctxHandoffBtn')?.addEventListener('click', () => {
    if (!state.activeConvId) return;
    const activeSess = getActiveSummary();
    const convPeerId = getPeerIdFromConv(state.activeConvId);
    const targetPeerId = activeSess
      ? (activeSess.isRemotePeer ? (activeSess.hostId || convPeerId) : '')
      : convPeerId;
    sendRpc('session.handoff', {
      sourceConversationId: state.activeConvId,
      targetPeerId,
      targetWorkspace: activeSess?.workspaceHint || '',
      includeSummary: true,
      model: activeSess?.model || '',
      turbo: true,
    });
    $('contextModal')?.classList.add('hidden');
    toast('Создание нового чата с саммари…');
  });

  function renderSessions() {
    $('sessCount').textContent = String(state.sessions.length);
    const box = $('sessionsList');
    if (!state.sessions.length) {
      box.innerHTML = `<div class="muted">Активных сессий в ~/.gemini/*/brain пока не найдено. Нажмите «+ Новая задача».</div>`;
      return;
    }
    box.innerHTML = state.sessions
      .map(
        (s) => `
      <div class="session-card ${s.id === state.activeConvId ? 'selected' : ''}" data-conv="${esc(s.id)}">
        <div class="session-head">
          <span class="session-title">${esc(s.title)}</span>
          <div style="display:flex;align-items:center;gap:6px">
            ${s.isRemotePeer && s.hostName ? `<span class="mono-tag" style="color:var(--cyan)">💻 ${esc(s.hostName)}</span>` : ''}
            <span class="dot ${s.status === 'working' ? 'dot-live' : 'dot-warn'}"></span>
          </div>
        </div>
        <div class="session-sub">
          <span>${esc(s.lastActivity)}</span>
          <span>${s.stepCount} шагов</span>
        </div>
      </div>`,
      )
      .join('');

    box.querySelectorAll('.session-card').forEach((card) => {
      card.addEventListener('click', () => openSession(card.dataset.conv));
    });
  }

  function openSession(convId) {
    state.activeConvId = convId;
    state.activeSummary = state.sessions.find((s) => s.id === convId) || null;
    updateChatHeaderControls(state.activeSummary);
    switchTab('chat');
    sendRpc('session.detail', { conversationId: convId });
    flushRevocableImageUrls();
  }

  function normalizeImgTarget(raw) {
    let s = String(raw || '').trim();
    if (s.startsWith('<') && s.endsWith('>') && s.length > 2) s = s.slice(1, -1).trim();
    return s.replace(/\s+"[^"]*"$/, '').trim();
  }

  function fileNameFromImg(raw) {
    const clean = normalizeImgTarget(raw).replace(/\\/g, '/').replace(/^file:\/\//i, '').split(/[?#]/)[0];
    const parts = clean.split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : 'image';
  }

  function decodeBase64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function requestImageChunkWs(rawPath, convId, chunkIndex, { thumb = false, maxWidth = 480 } = {}) {
    return new Promise((resolve) => {
      const reqId = `img_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const timer = setTimeout(() => {
        imageWaiters.delete(reqId);
        resolve(null);
      }, 15000);
      imageWaiters.set(reqId, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
      });
      const sent = sendRpc(
        'session.image',
        {
          path: rawPath,
          ...(convId ? { conversationId: convId } : {}),
          chunkIndex,
          ...(thumb ? { thumb: true, maxWidth } : {}),
        },
        reqId,
      );
      if (!sent) {
        clearTimeout(timer);
        imageWaiters.delete(reqId);
        resolve(null);
      }
    });
  }

  function flushRevocableImageUrls() {
    if (pendingRevokeUrls.size === 0) return;
    const activeSrcs = new Set();
    document.querySelectorAll('#stepsStream img, #artifactBody img, #lightboxImg').forEach((img) => {
      const cur = img.currentSrc || '';
      const attrSrc = img.getAttribute('src') || '';
      const propSrc = img.src || '';
      if (cur) activeSrcs.add(cur);
      if (attrSrc) activeSrcs.add(attrSrc);
      if (propSrc) activeSrcs.add(propSrc);
    });
    for (const u of [...pendingRevokeUrls]) {
      if (!activeSrcs.has(u)) {
        pendingRevokeUrls.delete(u);
        try {
          URL.revokeObjectURL(u);
        } catch {}
      }
    }
  }

  function loadRemoteImageUrl(
    rawPath,
    convId = state.activeConvId || '',
    { thumb = false, maxWidth = 480 } = {},
  ) {
    const cleanPath = normalizeImgTarget(rawPath);
    if (!cleanPath) return Promise.resolve('');
    const key = `${convId}|${cleanPath}|${thumb ? `t${maxWidth}` : 'full'}`;
    if (imageUrlCache.has(key)) {
      const hit = imageUrlCache.get(key);
      imageUrlCache.delete(key);
      imageUrlCache.set(key, hit);
      pendingRevokeUrls.delete(hit);
      return Promise.resolve(hit);
    }
    if (imageInFlight.has(key)) return imageInFlight.get(key);

    const task = (async () => {
      let blobUrl = '';
      const isEdgeWorker = location.hostname.includes('workers.dev');
      if (!isEdgeWorker && state.auth?.deviceToken) {
        try {
          const q = new URLSearchParams({ path: cleanPath });
          if (convId) q.set('conversationId', convId);
          if (thumb) {
            q.set('thumb', '1');
            q.set('w', String(maxWidth));
          }
          const res = await fetch(`/api/mobile/image?${q.toString()}`, {
            headers: { Authorization: `Bearer ${state.auth.deviceToken}` },
          });
          if (res.ok) {
            const blob = await res.blob();
            if (blob.size > 0) blobUrl = URL.createObjectURL(blob);
          }
        } catch {}
      }

      if (!blobUrl && state.ws && state.ws.readyState === WebSocket.OPEN) {
        try {
          const parts = [];
          let mimeType = 'image/png';
          let totalChunks = 1;
          for (let idx = 0; idx < totalChunks; idx++) {
            const res = await requestImageChunkWs(cleanPath, convId, idx, { thumb, maxWidth });
            if (!res || !res.ok) {
              parts.length = 0;
              break;
            }
            if (res.mimeType) mimeType = res.mimeType;
            totalChunks = Math.max(1, Math.min(512, Number(res.totalChunks) || 1));
            if (res.base64Data) parts.push(decodeBase64ToBytes(res.base64Data));
          }
          if (parts.length > 0) {
            const blob = new Blob(parts, { type: mimeType });
            blobUrl = URL.createObjectURL(blob);
          }
        } catch {}
      }

      if (blobUrl) {
        if (imageUrlCache.has(key)) {
          const prevUrl = imageUrlCache.get(key);
          imageUrlCache.delete(key);
          if (prevUrl && prevUrl !== blobUrl) pendingRevokeUrls.add(prevUrl);
        } else {
          while (imageUrlCache.size >= MAX_IMAGE_URL_CACHE) {
            const oldestKey = imageUrlCache.keys().next().value;
            if (oldestKey === undefined) break;
            const evictedUrl = imageUrlCache.get(oldestKey);
            imageUrlCache.delete(oldestKey);
            if (evictedUrl) pendingRevokeUrls.add(evictedUrl);
          }
        }
        imageUrlCache.set(key, blobUrl);
        flushRevocableImageUrls();
      }
      return blobUrl;
    })();

    imageInFlight.set(key, task);
    task.finally(() => imageInFlight.delete(key));
    return task;
  }

  let currentLightboxPath = '';
  async function openImageLightbox(rawPath, caption = '') {
    const clean = normalizeImgTarget(rawPath);
    if (!clean) return;
    currentLightboxPath = clean;
    $('lightboxTitle').textContent = caption || fileNameFromImg(clean);
    $('lightboxImg').removeAttribute('src');
    $('imageLightbox').classList.remove('hidden');
    const url = await loadRemoteImageUrl(clean, state.activeConvId || '', { thumb: false });
    if (url && currentLightboxPath === clean) {
      $('lightboxImg').src = url;
    } else if (!url && currentLightboxPath === clean) {
      toast('Не удалось загрузить изображение');
    }
  }

  $('lightboxCloseBtn')?.addEventListener('click', () => {
    $('imageLightbox').classList.add('hidden');
    $('lightboxImg')?.removeAttribute('src');
    flushRevocableImageUrls();
  });
  $('artifactCloseBtn')?.addEventListener('click', () => {
    $('artifactModal').classList.add('hidden');
    const body = $('artifactBody');
    if (body) body.innerHTML = '';
    flushRevocableImageUrls();
  });
  $('lightboxCopyBtn')?.addEventListener('click', () => {
    if (!currentLightboxPath) return;
    navigator.clipboard?.writeText(currentLightboxPath).then(() => toast('Путь скопирован')).catch(() => {});
  });

  function hydrateRemoteImages(container) {
    if (!container) return;
    container.querySelectorAll('[data-remote-img]').forEach((card) => {
      const rawPath = card.getAttribute('data-remote-img') || '';
      const imgEl = card.querySelector('img');
      const statusEl = card.querySelector('.chat-img-loading');
      if (!rawPath || !imgEl) return;
      loadRemoteImageUrl(rawPath, state.activeConvId || '', { thumb: true, maxWidth: 480 }).then((url) => {
        if (!url) {
          if (statusEl) statusEl.textContent = `Ошибка загрузки: ${fileNameFromImg(rawPath)}`;
          return;
        }
        imgEl.src = url;
        imgEl.classList.remove('hidden');
        if (statusEl) statusEl.remove();
      });
    });
  }

  function renderImageCardsHtml(items) {
    if (!items.length) return '';
    return `<div class="chat-img-grid">${items
      .map(
        (it) =>
          `<button type="button" class="chat-img-card" data-remote-img="${esc(it.path)}" data-img-cap="${esc(it.caption)}">` +
          `<div class="chat-img-stage"><span class="chat-img-loading muted" style="font-size:12px;">Загрузка ${esc(fileNameFromImg(it.path))}…</span><img class="hidden" alt="${esc(it.caption)}"></div>` +
          `<div class="chat-img-cap">🖼 ${esc(it.caption || fileNameFromImg(it.path))}</div>` +
          `</button>`,
      )
      .join('')}</div>`;
  }

  function renderRichContentWithImages(rawText) {
    const text = String(rawText || '');
    const re = /!\[([^\]]*)\]\(([^)]+)\)/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) out += esc(text.slice(last, m.index));
      const cap = (m[1] || '').trim();
      const target = normalizeImgTarget(m[2]);
      out += renderImageCardsHtml([{ path: target, caption: cap || fileNameFromImg(target) }]);
      last = m.index + m[0].length;
    }
    if (last < text.length) out += esc(text.slice(last));
    return out;
  }

  function renderArtifactsBar() {
    const bar = $('artifactsBar');
    if (!bar) return;
    if (!state.artifacts.length) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = state.artifacts
      .map((a) => {
        const isImg = a.kind === 'image' || IMAGE_EXT_RE.test(a.fileName || '');
        return `<button type="button" class="artifact-chip${isImg ? ' is-img' : ''}" data-art-name="${esc(a.fileName)}" data-art-img="${isImg ? '1' : '0'}">${isImg ? '🖼 ' : '📄 '}${esc(a.fileName)}</button>`;
      })
      .join('');
    bar.querySelectorAll('.artifact-chip').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fileName = btn.getAttribute('data-art-name') || '';
        const isImg = btn.getAttribute('data-art-img') === '1';
        if (isImg) {
          openImageLightbox(fileName, fileName);
          return;
        }
        const art = await new Promise((resolve) => {
          const reqId = `art_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const timer = setTimeout(() => {
            artifactWaiters.delete(reqId);
            resolve(null);
          }, 12000);
          artifactWaiters.set(reqId, {
            resolve: (val) => {
              clearTimeout(timer);
              resolve(val);
            },
          });
          sendRpc('session.artifact', { conversationId: state.activeConvId, fileName }, reqId);
        });
        $('artifactTitle').textContent = fileName;
        const body = $('artifactBody');
        body.innerHTML = art ? renderRichContentWithImages(art.content || '') : 'Не удалось загрузить файл.';
        $('artifactModal').classList.remove('hidden');
        hydrateRemoteImages(body);
        body.querySelectorAll('.chat-img-card').forEach((card) => {
          card.addEventListener('click', () =>
            openImageLightbox(card.getAttribute('data-remote-img'), card.getAttribute('data-img-cap')),
          );
        });
      });
    });
  }

  function extractStepImages(step) {
    const out = [];
    const seen = new Set();
    for (const m of step.media || []) {
      const ref = (m.path || m.uri || '').trim();
      if (ref && !seen.has(ref)) {
        seen.add(ref);
        out.push({ path: ref, caption: m.fileName || fileNameFromImg(ref) });
      }
    }
    if (step.role === 'user' && step.content) {
      let m;
      USER_IMG_PATH_RE.lastIndex = 0;
      while ((m = USER_IMG_PATH_RE.exec(step.content)) !== null) {
        const p = (m[1] || '').trim();
        if (p && !seen.has(p)) {
          seen.add(p);
          out.push({ path: p, caption: fileNameFromImg(p) });
        }
      }
    }
    return out;
  }

  function renderSteps(scrollBottom = false) {
    const stream = $('stepsStream');
    const visible = state.steps.filter((s) => s.role !== 'tool_result');
    const liveHtml = state.liveStream
      ? `<div class="stream-live-card"><div class="stream-live-head">⚡ Поток в реальном времени${state.liveStream.tool ? ' · ' + esc(state.liveStream.tool) : ''}</div>${state.liveStream.thinking ? `<div class="think-body">${esc(state.liveStream.thinking)}</div>` : ''}${state.liveStream.message ? `<div class="agent-reply">${esc(state.liveStream.message)}</div>` : ''}</div>`
      : '';
    if (!visible.length && !liveHtml) {
      stream.innerHTML = `<div class="muted">История шагов пуста. Напишите промпт внизу!</div>`;
      flushRevocableImageUrls();
      return;
    }
    stream.innerHTML = visible
      .map((s) => {
        const mediaImgs = extractStepImages(s);
        const mediaHtml = renderImageCardsHtml(mediaImgs);
        if (s.role === 'user') {
          return `<div class="step-user">${mediaHtml}${esc(s.content)}</div>`;
        }
        const thinkHtml = s.thinking
          ? `<details class="think-details"><summary>Размышление агента</summary><div class="think-body">${esc(s.thinking)}</div></details>`
          : '';
        const toolsHtml = (s.toolCalls || [])
          .map((tc) => `<div class="tool-pill">${esc(tc.summary)}</div>`)
          .join('');
        const bodyHtml = s.content ? `<div class="agent-reply">${renderRichContentWithImages(s.content)}</div>` : '';
        return `<div class="step-agent">${thinkHtml}${toolsHtml}${mediaHtml}${bodyHtml}</div>`;
      })
      .join('') + liveHtml;

    hydrateRemoteImages(stream);
    stream.querySelectorAll('.chat-img-card').forEach((card) => {
      card.addEventListener('click', () =>
        openImageLightbox(card.getAttribute('data-remote-img'), card.getAttribute('data-img-cap')),
      );
    });
    flushRevocableImageUrls();

    if (scrollBottom) {
      stream.scrollTop = stream.scrollHeight;
    }
  }

  // Send Prompt / New Session
  $('newSessionBtn').addEventListener('click', () => {
    state.activeConvId = null;
    state.activeSummary = null;
    state.steps = [];
    state.artifacts = [];
    state.liveStream = null;
    $('chatHeader').textContent = state.newChatTurbo ? 'Новый Турбо-чат' : 'Новая сессия';
    updateChatHeaderControls(null);
    renderArtifactsBar();
    renderSteps();
    switchTab('chat');
    $('promptInput').focus();
  });

  $('refreshSessionsBtn').addEventListener('click', () => sendRpc('sessions.list', {}));

  let mentionTimer = null;
  $('promptInput')?.addEventListener('input', (e) => {
    const val = e.target.value || '';
    const m = /(?:^|\s)@([^\s@]{1,40})$/.exec(val.slice(0, e.target.selectionStart || val.length));
    clearTimeout(mentionTimer);
    if (!m) {
      $('mentionHints')?.classList.add('hidden');
      return;
    }
    mentionTimer = setTimeout(() => {
      sendRpc('workspace.search_files', { query: m[1], limit: 8 });
    }, 220);
  });

  function renderMentionHints(files) {
    const box = $('mentionHints');
    if (!box) return;
    if (!files.length) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    box.innerHTML = files
      .map((f) => `<button type="button" class="mention-pill" data-path="${esc(f.path)}">@${esc(f.path)}</button>`)
      .join('');
    box.querySelectorAll('.mention-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        const inp = $('promptInput');
        inp.value = inp.value.replace(/@[^\s@]*$/, `@${btn.dataset.path} `);
        box.classList.add('hidden');
        inp.focus();
      });
    });
  }

  document.querySelectorAll('.slash-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const inp = $('promptInput');
      inp.value = chip.dataset.slash;
      inp.focus();
    });
  });

  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const prompt = $('promptInput').value.trim();
    if (!prompt) return;
    $('promptInput').value = '';
    $('mentionHints')?.classList.add('hidden');
    if (state.activeConvId) {
      state.steps.push({ stepIndex: 999999, role: 'user', content: prompt });
      renderSteps(true);
      sendRpc('chat.send', { conversationId: state.activeConvId, prompt });
    } else {
      sendRpc('chat.new', {
        prompt,
        ...(state.newChatPeerId ? { peerId: state.newChatPeerId } : {}),
        turbo: state.newChatTurbo,
        model: state.selectedModel || undefined,
      });
    }
  });

  // Workspace Diffs
  $('refreshGitBtn').addEventListener('click', () => sendRpc('workspace.status', {}));

  function renderWorkspace(p) {
    $('gitBranchLabel').textContent = p.branch || 'workspace';
    const files = p.files || [];
    $('diffCount').textContent = String(files.length);
    const box = $('gitFilesList');
    if (!files.length) {
      box.innerHTML = `<div class="muted">Нет незакоммиченных изменений в рабочей директории (${esc(p.workspace || '')}).</div>`;
      $('diffViewer').classList.add('hidden');
      return;
    }
    box.innerHTML = files
      .map(
        (f) => `
      <div class="session-card" data-path="${esc(f.path)}">
        <div class="session-head">
          <span class="session-title">${esc(f.path)}</span>
          <span class="mono-tag">${esc(f.status)}</span>
        </div>
      </div>`,
      )
      .join('');

    box.querySelectorAll('.session-card').forEach((el) => {
      el.addEventListener('click', () => sendRpc('workspace.diff', { path: el.dataset.path }));
    });
  }

  function renderDiff(p) {
    const viewer = $('diffViewer');
    viewer.classList.remove('hidden');
    const lines = String(p.diff || '').split('\n');
    viewer.innerHTML = lines
      .map((l) => {
        if (l.startsWith('+++') || l.startsWith('---') || l.startsWith('@@')) {
          return `<span class="diff-hunk">${esc(l)}</span>`;
        }
        if (l.startsWith('+')) return `<span class="diff-add">${esc(l)}</span>`;
        if (l.startsWith('-')) return `<span class="diff-del">${esc(l)}</span>`;
        return `<span>${esc(l)}\n</span>`;
      })
      .join('');
  }

  // Quick Terminal
  document.querySelectorAll('.cmd-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      $('cmdInput').value = chip.dataset.cmd;
      sendRpc('terminal.exec', { command: chip.dataset.cmd });
    });
  });

  $('termForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const cmd = $('cmdInput').value.trim();
    if (!cmd) return;
    $('termOutput').textContent = `$ ${cmd}\nВыполнение…`;
    sendRpc('terminal.exec', { command: cmd });
  });

  // Sticky bottom Pending File Changes bar intentionally hidden so it never clutters Chat;
  // laptop automatically accepts & saves all file changes when each task completes.
  function renderPendingChanges() {
    const bar = $('pendingChangesBar');
    if (bar) bar.classList.add('hidden');
    state.changesExpanded = false;
    $('pendingChangesDrawer')?.classList.add('hidden');
    $('pendingChangesDiff')?.classList.add('hidden');
  }

  // Urgent PreToolUse Approval Sheet (supports single item & batch queue with "Сохранить всё / Разрешить всё")
  function renderApprovalSheet() {
    const sheet = $('approvalSheet');
    const queue = state.pendingApprovals;
    const item = queue[0];
    if (!item) {
      sheet.classList.add('hidden');
      return;
    }
    sheet.classList.remove('hidden');
    const isBatch = queue.length > 1;
    const allFiles = queue.every((q) => q.toolName === 'write_file' || q.toolName === 'edit_file');

    const pill = $('approvalTitlePill');
    if (pill) {
      pill.textContent = isBatch
        ? `Ожидают подтверждения (${queue.length})`
        : 'Запрос разрешения тула';
    }
    $('approvalToolName').textContent = isBatch
      ? allFiles
        ? `Запись файлов (${queue.length})`
        : `Очередь запросов (${queue.length})`
      : item.toolName;

    const summaryEl = $('approvalSummary');
    const queueBox = $('approvalQueueList');
    if (isBatch && queueBox) {
      summaryEl.classList.add('hidden');
      queueBox.classList.remove('hidden');
      queueBox.innerHTML = queue
        .map(
          (q) => `
        <div class="approval-queue-item">
          <div style="min-width:0;flex:1">
            <strong style="font-family:var(--font-mono)">${esc(q.toolName)}</strong>
            <div class="muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(q.args?.CommandLine || q.args?.Path || q.summary || '')}</div>
          </div>
          <button type="button" class="btn-ghost sm" data-apr-one="${esc(q.id)}">ОК</button>
        </div>`,
        )
        .join('');
      queueBox.querySelectorAll('button[data-apr-one]').forEach((b) => {
        b.addEventListener('click', () => {
          sendRpc('approval.decide', { id: b.dataset.aprOne, decision: 'allow' });
          state.pendingApprovals = state.pendingApprovals.filter((x) => x.id !== b.dataset.aprOne);
          renderApprovalSheet();
        });
      });
    } else {
      summaryEl.classList.remove('hidden');
      queueBox?.classList.add('hidden');
      summaryEl.textContent =
        item.args?.CommandLine || item.summary || JSON.stringify(item.args, null, 2);
    }

    $('approvalCwd').textContent = item.cwd || '';
    const leftSec = Math.max(0, Math.round(((item.expiresAt || Date.now()) - Date.now()) / 1000));
    $('approvalTimer').textContent = `${leftSec}s`;
    $('btnAllowOnce').textContent = isBatch
      ? allFiles
        ? `Сохранить всё (${queue.length})`
        : `Разрешить всё (${queue.length})`
      : 'Разрешить';
    $('btnDenyTool').textContent = isBatch ? 'Отклонить всё' : 'Заблокировать';
  }

  setInterval(() => {
    if (state.pendingApprovals.length) renderApprovalSheet();
  }, 1000);

  function decideCurrent(decision) {
    if (!state.pendingApprovals.length) return;
    if (state.pendingApprovals.length > 1) {
      const ids = state.pendingApprovals.map((a) => a.id);
      sendRpc('approval.decide_batch', { ids, decision });
      state.pendingApprovals = [];
      renderApprovalSheet();
      return;
    }
    const item = state.pendingApprovals[0];
    sendRpc('approval.decide', { id: item.id, decision });
    state.pendingApprovals.shift();
    renderApprovalSheet();
  }

  $('btnAllowOnce').addEventListener('click', () => decideCurrent('allow'));
  $('btnAllowSession').addEventListener('click', () => decideCurrent('allow_session'));
  $('btnDenyTool').addEventListener('click', () => decideCurrent('deny'));

  // Environment, Schedules & Host Telemetry Tab
  function refreshEnvTab() {
    sendRpc('host.telemetry', {});
    sendRpc('env.list', {});
    sendRpc('schedules.list', {});
  }
  $('refreshEnvBtn')?.addEventListener('click', refreshEnvTab);

  function renderHostTelemetry() {
    const box = $('hostTelemetryBox');
    const t = state.hostTelemetry;
    if (!box || !t) return;
    const usedGb = ((t.usedMemBytes || 0) / (1024 ** 3)).toFixed(1);
    const totalGb = ((t.totalMemBytes || 0) / (1024 ** 3)).toFixed(0);
    const batt = t.battery ? ` • Батарея: ${t.battery.percent}%${t.battery.charging ? ' ⚡' : ''}` : '';
    box.innerHTML = `<strong>${esc(t.hostname || 'Mac')}</strong> · CPU ${t.cpuPercent}% (${t.cpuCount} ядер) · RAM ${usedGb}/${totalGb} ГБ (${t.memPercent}%)${batt}`;
  }

  function renderSchedulesList() {
    const box = $('schedulesList');
    if (!box) return;
    if (!state.schedules.length) {
      box.innerHTML = '<div class="muted">Нет запланированных задач.</div>';
      return;
    }
    box.innerHTML = state.schedules
      .map(
        (s) => `
      <div class="session-card">
        <div class="session-head">
          <span class="session-title">${esc(s.name)}</span>
          <button type="button" class="btn-ghost sm" data-sch-run="${esc(s.id)}">▶ Запуск</button>
        </div>
        <div class="session-sub"><span>${esc(s.cronExpr || 'каждые ' + s.intervalMinutes + ' мин')}</span><span>${esc(s.lastStatus)}</span></div>
      </div>`,
      )
      .join('');
    box.querySelectorAll('button[data-sch-run]').forEach((b) => {
      b.addEventListener('click', () => sendRpc('schedules.run', { id: b.dataset.schRun }));
    });
  }

  function renderEnvList() {
    const box = $('envSummaryList');
    const e = state.envInfo;
    if (!box || !e) return;
    const items = [];
    for (const m of e.mcpServers || []) {
      items.push(`<div class="session-card"><div class="session-head"><span class="session-title">MCP: ${esc(m.name)}</span><span class="mono-tag">${esc(m.transport)}</span></div></div>`);
    }
    for (const sk of (e.skills || []).slice(0, 12)) {
      items.push(`<div class="session-card"><div class="session-head"><span class="session-title">Skill: ${esc(sk.name)}</span><span class="mono-tag">${esc(sk.source)}</span></div></div>`);
    }
    box.innerHTML = items.length ? items.join('') : '<div class="muted">MCP/скиллы не найдены.</div>';
  }

  // Interactive Question Modal
  function renderQuestionSheet() {
    const sheet = $('questionSheet');
    const body = $('questionBody');
    const q = state.pendingQuestions[0];
    if (!sheet || !body || !q) {
      sheet?.classList.add('hidden');
      return;
    }
    sheet.classList.remove('hidden');
    body.innerHTML = (q.questions || [])
      .map(
        (item, idx) => `
      <div>
        <div style="font-weight:600;margin-bottom:4px">${esc(item.question)}</div>
        ${(item.options || [])
          .map(
            (opt) =>
              `<button type="button" class="q-opt-btn ${state.questionSelections[idx] === opt ? 'selected' : ''}" data-qidx="${idx}" data-opt="${esc(opt)}">${esc(opt)}</button>`,
          )
          .join('')}
        <input type="text" class="mono-input" style="margin-top:6px;width:100%" placeholder="Или свой ответ…" data-qcustom="${idx}" value="${esc(state.questionSelections['c' + idx] || '')}">
      </div>`,
      )
      .join('');
    body.querySelectorAll('button[data-qidx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.questionSelections[btn.dataset.qidx] = btn.dataset.opt;
        renderQuestionSheet();
      });
    });
    body.querySelectorAll('input[data-qcustom]').forEach((inp) => {
      inp.addEventListener('input', () => {
        state.questionSelections['c' + inp.dataset.qcustom] = inp.value;
      });
    });
  }

  $('btnForwardQuestion')?.addEventListener('click', () => {
    const q = state.pendingQuestions[0];
    if (!q) return;
    sendRpc('question.forward_desktop', { id: q.id });
    state.pendingQuestions.shift();
    state.questionSelections = {};
    renderQuestionSheet();
  });

  $('btnSubmitQuestion')?.addEventListener('click', () => {
    const q = state.pendingQuestions[0];
    if (!q) return;
    const answers = (q.questions || []).map((item, idx) => {
      const custom = (state.questionSelections['c' + idx] || '').trim();
      return custom || state.questionSelections[idx] || item.options?.[0] || '';
    });
    sendRpc('question.answer', { id: q.id, answers });
    state.pendingQuestions.shift();
    state.questionSelections = {};
    renderQuestionSheet();
    toast('Ответ отправлен агенту');
  });

  boot();
})();

