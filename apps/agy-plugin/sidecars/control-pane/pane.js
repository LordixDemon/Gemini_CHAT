(() => {
  const $ = (id) => document.getElementById(id);
  const rpcFetch = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;

  let lastStatus = null;
  let lastQrUrl = '';
  let cfDirty = false;
  let activeTab = 'cockpit';
  let hostFilter = 'all'; // 'all' | 'local' | peerId
  let statusFilter = 'all'; // 'all' | 'inbox' | 'working' | 'attention' | 'error'
  let activeConvId = null; // null when creating new chat or viewing list
  let inChatView = false;
  let activeDetail = null;
  let activeChatStepsKey = '';
  let newChatPeerId = ''; // '' = local
  let newChatTurbo = true;
  let sendingPrompt = false;
  let metricsPollCounter = 0;
  const imageDataCache = new Map();
  const updatingPeerIds = new Set();
  const MAX_IMAGE_DATA_CACHE = 48;
  const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|heic|heif|svg)(?:[?#].*)?$/i;
  const USER_IMG_PATH_RE = /(?:^|:\s*|`|\()((?:file:\/\/)?(?:\/[^\s`)\]]+|\.antigravity-uploads\/[^\s`)\]]+)\.(?:png|jpe?g|webp|gif|bmp|heic|heif|svg))(?=`|\s|$|\))/gim;

  async function apiGet(path) {
    const res = await rpcFetch(path, { method: 'GET' });
    return res.json();
  }

  async function apiAction(payload, rerenderStatus = true) {
    const res = await rpcFetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const out = await res.json();
    if (rerenderStatus) {
      if (out?.status?.ok) render(out.status);
      else if (out?.ok && out?.pairing) render(out);
    }
    return out;
  }

  async function callBridgeRpc(type, payload = {}) {
    return apiAction({ action: 'rpc', type, payload }, false);
  }

  function esc(s) {
    return String(s ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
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

  function isScopedConvId(cid) {
    const s = String(cid || '').trim();
    if (!s || s === 'global') return false;
    if (s.startsWith('peer:') && s.endsWith(':global')) return false;
    return true;
  }

  function hasApprovalFor(convId, st) {
    const target = String(convId || '').trim();
    if (!isScopedConvId(target)) return false;
    const list = Array.isArray(st?.pendingApprovals) ? st.pendingApprovals : [];
    return list.some((a) => {
      const cid = String(a?.conversationId || '').trim();
      return isScopedConvId(cid) && cid === target;
    });
  }

  function hasQuestionFor(sess, st) {
    if (sess?.hasPendingQuestion) return true;
    const target = String(sess?.id || '').trim();
    if (!isScopedConvId(target)) return false;
    const list = Array.isArray(st?.pendingQuestions) ? st.pendingQuestions : [];
    return list.some((q) => {
      const cid = String(q?.conversationId || '').trim();
      return isScopedConvId(cid) && cid === target;
    });
  }

  function updateActiveChatContextChip(summary) {
    const btn = $('activeChatCtxBtn');
    const txt = $('activeChatCtxText');
    const fill = $('activeChatCtxFill');
    if (!btn) return;
    if (!activeConvId) {
      btn.classList.add('hidden');
      btn.classList.remove('ctx-warn', 'ctx-danger');
      if (fill) {
        fill.style.width = '0%';
        fill.classList.remove('ctx-warn', 'ctx-danger');
      }
      return;
    }
    const stats = computeContextStats(summary);
    if (stats.ctxTok > 0) {
      const label = `${formatTokenLimit(stats.ctxTok)} / ${formatTokenLimit(stats.ctxLimit)} · ${stats.pct}%`;
      if (txt) txt.textContent = label;
      btn.classList.remove('hidden', 'ctx-warn', 'ctx-danger');
      if (stats.tone) btn.classList.add(stats.tone);
      if (fill) {
        fill.style.width = `${stats.barPct}%`;
        fill.classList.remove('ctx-warn', 'ctx-danger');
        if (stats.tone) fill.classList.add(stats.tone);
      }
    } else {
      btn.classList.add('hidden');
      btn.classList.remove('ctx-warn', 'ctx-danger');
      if (fill) {
        fill.style.width = '0%';
        fill.classList.remove('ctx-warn', 'ctx-danger');
      }
    }
  }

  function switchPaneTab(tab) {
    activeTab = tab;
    document.querySelectorAll('.pane-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.paneTab === tab);
    });
    ['cockpit', 'peers', 'mobile'].forEach((name) => {
      $(`tab-${name}`)?.classList.toggle('hidden', name !== tab);
    });
  }

  document.querySelectorAll('.pane-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchPaneTab(btn.dataset.paneTab));
  });

  function getPeerIdFromConv(convId) {
    const s = String(convId || '');
    if (!s.startsWith('peer:')) return '';
    const rest = s.slice(5);
    const idx = rest.indexOf(':');
    return idx > 0 ? rest.slice(0, idx) : '';
  }

  function currentTargetPeerId() {
    if (activeConvId) return getPeerIdFromConv(activeConvId);
    return newChatPeerId;
  }

  function currentHostLabel() {
    const pid = currentTargetPeerId();
    if (!pid) return lastStatus?.machineName || 'Этот ПК';
    const peer = (lastStatus?.lanPeers || []).find((p) => p.peerId === pid);
    return peer ? peer.machineName : pid;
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

  async function loadSidecarImageUrl(
    rawPath,
    convId = activeConvId || '',
    { thumb = false, maxWidth = 480 } = {},
  ) {
    const cleanPath = normalizeImgTarget(rawPath);
    if (!cleanPath) return '';
    const key = `${convId}|${cleanPath}|${thumb ? `t${maxWidth}` : 'full'}`;
    if (imageDataCache.has(key)) {
      const hit = imageDataCache.get(key);
      imageDataCache.delete(key);
      imageDataCache.set(key, hit);
      return hit;
    }
    const res = await apiAction(
      {
        action: 'fetchImage',
        path: cleanPath,
        conversationId: convId,
        peerId: currentTargetPeerId(),
        ...(thumb ? { thumb: true, maxWidth } : {}),
      },
      false,
    );
    if (!res?.ok || !res.base64Data) return '';
    const dataUrl = `data:${res.mimeType || 'image/png'};base64,${res.base64Data}`;
    if (imageDataCache.has(key)) {
      imageDataCache.delete(key);
    } else {
      while (imageDataCache.size >= MAX_IMAGE_DATA_CACHE) {
        const oldestKey = imageDataCache.keys().next().value;
        if (oldestKey === undefined) break;
        imageDataCache.delete(oldestKey);
      }
    }
    imageDataCache.set(key, dataUrl);
    return dataUrl;
  }

  function hydrateImages(container, convId = activeConvId || '') {
    if (!container) return;
    container.querySelectorAll('[data-img-src]').forEach((card) => {
      const p = card.getAttribute('data-img-src') || '';
      const img = card.querySelector('img');
      const status = card.querySelector('.img-status');
      if (!p || !img) return;
      loadSidecarImageUrl(p, convId, { thumb: true, maxWidth: 480 }).then((url) => {
        if (!url) {
          if (status) status.textContent = `Не удалось загрузить ${fileNameFromImg(p)}`;
          return;
        }
        img.src = url;
        img.classList.remove('hidden');
        if (status) status.remove();
      });
    });
    container.querySelectorAll('.inline-img-card').forEach((card) => {
      card.addEventListener('click', () =>
        openImageOverlay(card.getAttribute('data-img-src'), card.getAttribute('data-img-cap'), convId),
      );
    });
  }

  async function openImageOverlay(rawPath, caption = '', convId = activeConvId || '') {
    $('overlayTitle').textContent = caption || fileNameFromImg(rawPath);
    $('overlayBody').innerHTML = `<div class="muted-small">Загрузка изображения…</div>`;
    $('sidecarOverlay').classList.remove('hidden');
    const url = await loadSidecarImageUrl(rawPath, convId, { thumb: false });
    if (url) {
      $('overlayBody').innerHTML = `<img class="full-img" src="${url}" alt="${esc(caption)}">`;
    } else {
      $('overlayBody').innerHTML = `<div class="error-inline">Не удалось загрузить ${esc(fileNameFromImg(rawPath))}</div>`;
    }
  }

  $('overlayCloseBtn')?.addEventListener('click', () => $('sidecarOverlay').classList.add('hidden'));

  function renderImageCards(items) {
    if (!items.length) return '';
    return items
      .map(
        (it) =>
          `<button type="button" class="inline-img-card" data-img-src="${esc(it.path)}" data-img-cap="${esc(it.caption)}">` +
          `<span class="img-status muted-small" style="padding:14px">Загрузка ${esc(fileNameFromImg(it.path))}…</span>` +
          `<img class="hidden" alt="${esc(it.caption)}">` +
          `<span class="inline-img-cap">🖼 ${esc(it.caption || fileNameFromImg(it.path))}</span>` +
          `</button>`,
      )
      .join('');
  }

  function renderRichMarkdownText(raw) {
    const text = String(raw || '');
    const re = /!\[([^\]]*)\]\(([^)]+)\)/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) out += esc(text.slice(last, m.index));
      const target = normalizeImgTarget(m[2]);
      const cap = (m[1] || '').trim() || fileNameFromImg(target);
      out += renderImageCards([{ path: target, caption: cap }]);
      last = m.index + m[0].length;
    }
    if (last < text.length) out += esc(text.slice(last));
    return out;
  }

  function extractStepImages(s) {
    const out = [];
    const seen = new Set();
    for (const m of s.media || []) {
      const ref = (m.path || m.uri || '').trim();
      if (ref && !seen.has(ref)) {
        seen.add(ref);
        out.push({ path: ref, caption: m.fileName || fileNameFromImg(ref) });
      }
    }
    if (s.role === 'user' && s.content) {
      let m;
      USER_IMG_PATH_RE.lastIndex = 0;
      while ((m = USER_IMG_PATH_RE.exec(s.content)) !== null) {
        const p = (m[1] || '').trim();
        if (p && !seen.has(p)) {
          seen.add(p);
          out.push({ path: p, caption: fileNameFromImg(p) });
        }
      }
    }
    return out;
  }

  function updateCockpitAttentionCounters(st) {
    const allSessions = Array.isArray(st?.sessions) ? st.sessions : [];
    let attentionCount = 0;
    let inboxCount = 0;
    for (const s of allSessions) {
      const appr = hasApprovalFor(s.id, st);
      const ques = hasQuestionFor(s, st);
      if (appr || ques) attentionCount += 1;
      if (appr || ques || s.status === 'error' || s.status === 'working') inboxCount += 1;
    }
    const tabBadge = $('cockpitAttentionBadge');
    if (tabBadge) {
      if (attentionCount > 0) {
        tabBadge.textContent = String(attentionCount);
        tabBadge.classList.remove('hidden');
      } else {
        tabBadge.classList.add('hidden');
      }
    }
    return { attentionCount, inboxCount };
  }

  function renderCockpitSessions(st) {
    const peers = st.lanPeers || [];
    if (
      hostFilter !== 'all' &&
      hostFilter !== 'local' &&
      !peers.some((p) => p.peerId === hostFilter)
    ) {
      hostFilter = 'all';
    }
    const filterBar = $('hostFilterBar');
    const filterItems = [
      { id: 'all', label: 'Все чаты' },
      { id: 'local', label: `Этот ПК` },
      ...peers.map((p) => ({
        id: p.peerId,
        label: `${p.status === 'connected' ? '🟢 ' : '⚪ '}${p.machineName}`,
      })),
    ];
    filterBar.innerHTML = filterItems
      .map(
        (f) =>
          `<button type="button" class="filter-chip${hostFilter === f.id ? ' active' : ''}" data-host-filter="${esc(f.id)}">${esc(f.label)}</button>`,
      )
      .join('');
    filterBar.querySelectorAll('[data-host-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        hostFilter = btn.dataset.hostFilter;
        if (lastStatus) renderCockpitSessions(lastStatus);
      });
    });

    const allSessions = Array.isArray(st.sessions) ? st.sessions : [];
    updateCockpitAttentionCounters(st);

    const decorated = allSessions.map((s) => {
      const hasApproval = hasApprovalFor(s.id, st);
      const hasQuestion = hasQuestionFor(s, st);
      const needsAttention = hasApproval || hasQuestion;
      const priority = needsAttention ? 0 : s.status === 'error' ? 1 : s.status === 'working' ? 2 : 3;
      const updatedMs = Number.isFinite(Number(s.updatedAtMs)) ? Number(s.updatedAtMs) : 0;
      return { s, hasApproval, hasQuestion, needsAttention, priority, updatedMs };
    });

    const hostScoped = decorated.filter(({ s }) => {
      if (hostFilter === 'local' && s.isRemotePeer) return false;
      if (hostFilter !== 'all' && hostFilter !== 'local' && s.hostId !== hostFilter) return false;
      return true;
    });

    let scopedInboxCount = 0;
    let scopedAttentionCount = 0;
    let scopedWorkingCount = 0;
    let scopedErrorCount = 0;
    for (const item of hostScoped) {
      if (item.needsAttention) scopedAttentionCount += 1;
      if (item.needsAttention || item.s.status === 'error' || item.s.status === 'working') {
        scopedInboxCount += 1;
      }
      if (item.s.status === 'working') scopedWorkingCount += 1;
      if (item.s.status === 'error') scopedErrorCount += 1;
    }

    const statusBar = $('statusFilterBar');
    if (statusBar) {
      const statusItems = [
        { id: 'all', label: 'Все', alert: false },
        { id: 'inbox', label: `Входящие (${scopedInboxCount})`, alert: scopedInboxCount > 0 },
        {
          id: 'working',
          label: scopedWorkingCount > 0 ? `В работе (${scopedWorkingCount})` : 'В работе',
          alert: false,
        },
        {
          id: 'attention',
          label: `Внимание (${scopedAttentionCount})`,
          alert: scopedAttentionCount > 0,
        },
        {
          id: 'error',
          label: scopedErrorCount > 0 ? `Ошибки (${scopedErrorCount})` : 'Ошибки',
          alert: false,
        },
      ];
      statusBar.innerHTML = statusItems
        .map(
          (f) =>
            `<button type="button" class="filter-chip${statusFilter === f.id ? ' active' : ''}${f.alert ? ' has-alert' : ''}" data-status-filter="${esc(f.id)}">${esc(f.label)}</button>`,
        )
        .join('');
      statusBar.querySelectorAll('[data-status-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          statusFilter = btn.dataset.statusFilter;
          if (lastStatus) renderCockpitSessions(lastStatus);
        });
      });
    }

    const filtered = hostScoped.filter(({ s, needsAttention }) => {
      if (statusFilter === 'inbox') return needsAttention || s.status === 'error' || s.status === 'working';
      if (statusFilter === 'working') return s.status === 'working';
      if (statusFilter === 'attention') return needsAttention;
      if (statusFilter === 'error') return s.status === 'error';
      return true;
    });

    if (statusFilter === 'inbox') {
      filtered.sort((a, b) => a.priority - b.priority || b.updatedMs - a.updatedMs);
    }

    const listEl = $('cockpitSessionsList');
    if (!filtered.length) {
      listEl.innerHTML = `<div class="card"><div class="muted-small">${
        peers.length === 0 && hostFilter !== 'local' && statusFilter === 'all'
          ? 'Нет чатов. Подключите другую машину во вкладке «LAN Машины» или начните новый чат.'
          : 'Нет чатов для выбранного фильтра.'
      }</div></div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map(({ s, hasApproval, hasQuestion, needsAttention }) => {
        const hostTag = s.isRemotePeer
          ? `<span class="host-pill">💻 ${esc(s.hostName || 'LAN')}</span>`
          : `<span class="host-pill local">Локально</span>`;
        const badgesHtml =
          (hasApproval ? `<span class="badge-warn-xs">Approval</span>` : '') +
          (hasQuestion ? `<span class="badge-question-xs">Вопрос</span>` : '');
        const statusCls =
          s.status === 'working' ? 'status-working' : s.status === 'error' ? 'status-error' : '';
        const itemCls = needsAttention
          ? ' needs-attention'
          : s.status === 'error'
            ? ' is-error'
            : '';
        return `
          <button type="button" class="session-item${itemCls}" data-open-conv="${esc(s.id)}">
            <div class="session-top">
              <span class="session-title">${esc(s.title || s.id)}</span>
              <div style="display:flex;align-items:center;gap:4px;flex-shrink:0">
                ${badgesHtml}
                ${hostTag}
              </div>
            </div>
            <div class="device-meta">
              <span class="${statusCls}">${esc(s.status || 'idle')}</span>
              ${s.workspaceName ? ` · ${esc(s.workspaceName)}` : ''}
              ${s.model ? ` · ${esc(s.model)}` : ''}
            </div>
            ${s.lastActivity ? `<div class="muted-small" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.lastActivity)}</div>` : ''}
          </button>`;
      })
      .join('');

    listEl.querySelectorAll('[data-open-conv]').forEach((btn) => {
      btn.addEventListener('click', () => openCockpitChat(btn.dataset.openConv));
    });
  }

  function renderModelAndHostSelectors() {
    const st = lastStatus;
    if (!st) return;
    const peers = (st.lanPeers || []).filter((p) => p.status === 'connected');

    const hostSel = $('chatHostSelect');
    if (!activeConvId) {
      hostSel.classList.remove('hidden');
      hostSel.innerHTML = [
        `<option value="">Этот ПК (${esc(st.machineName)})</option>`,
        ...peers.map((p) => `<option value="${esc(p.peerId)}">💻 ${esc(p.machineName)}</option>`),
      ].join('');
      hostSel.value = newChatPeerId;
    } else {
      hostSel.classList.add('hidden');
    }

    const pid = currentTargetPeerId();
    const peer = pid ? peers.find((p) => p.peerId === pid) : null;
    const models = peer ? peer.availableModels || [] : st.availableModels || [];
    const curModel =
      activeDetail?.summary?.model ||
      (peer ? peer.defaultModel || peer.resolvedDefaultModel : st.defaultModel || st.resolvedDefaultModel) ||
      '';
    const modelSel = $('chatModelSelect');
    const opts = [`<option value="">Модель: Авто</option>`];
    for (const m of models) {
      opts.push(`<option value="${esc(m.id)}">${esc(m.label || m.id)}</option>`);
    }
    if (curModel && !models.some((m) => m.id === curModel)) {
      opts.push(`<option value="${esc(curModel)}">${esc(curModel)}</option>`);
    }
    modelSel.innerHTML = opts.join('');
    modelSel.value = curModel;

    $('chatTurboBtn').classList.toggle('hidden', Boolean(activeConvId));
    $('chatTurboBtn').classList.toggle('turbo-on', newChatTurbo);
    $('chatTurboBtn').textContent = newChatTurbo ? '⚡ Турбо' : 'Обычный';
  }

  async function openCockpitChat(convId) {
    activeConvId = convId;
    inChatView = true;
    activeDetail = null;
    activeChatStepsKey = '';
    $('cockpitSessionsView').classList.add('hidden');
    $('cockpitChatView').classList.remove('hidden');
    $('remoteToolsDrawer').classList.add('hidden');
    $('handoffChatBtn')?.classList.remove('hidden');
    updateActiveChatContextChip(null);
    $('chatStepsList').innerHTML = `<div class="muted-small">Загрузка истории чата…</div>`;
    renderModelAndHostSelectors();
    await refreshActiveChat(true);
  }

  function startNewCockpitChat() {
    activeConvId = null;
    inChatView = true;
    activeDetail = null;
    activeChatStepsKey = '';
    if (hostFilter !== 'all' && hostFilter !== 'local') {
      newChatPeerId = hostFilter;
    } else {
      newChatPeerId = '';
    }
    $('cockpitSessionsView').classList.add('hidden');
    $('cockpitChatView').classList.remove('hidden');
    $('remoteToolsDrawer').classList.add('hidden');
    $('handoffChatBtn')?.classList.add('hidden');
    $('activeChatTitle').textContent = newChatTurbo ? 'Новый Турбо-чат' : 'Новый чат';
    $('activeChatMeta').textContent = `Машина: ${currentHostLabel()}`;
    $('stopRemoteChatBtn').classList.add('hidden');
    $('chatArtifactsBar').classList.add('hidden');
    updateActiveChatContextChip(null);
    $('chatStepsList').innerHTML = `<div class="muted-small">Выберите машину сверху и напишите промпт — чат запустится прямо на ней.</div>`;
    renderModelAndHostSelectors();
    $('remotePromptInput').focus();
  }

  async function refreshActiveChat(forceScroll = false) {
    if (!inChatView || !activeConvId) return;
    const res = await callBridgeRpc('session.detail', { conversationId: activeConvId, maxSteps: 120 });
    const detail = res?.payload?.detail;
    if (!detail) return;
    activeDetail = detail;

    const sum = detail.summary || {};
    $('activeChatTitle').textContent = sum.title || activeConvId;
    $('activeChatMeta').textContent = `${sum.isRemotePeer ? `💻 ${sum.hostName}` : 'Локально'} · ${sum.status || 'idle'}${sum.workspaceName ? ` · ${sum.workspaceName}` : ''}`;
    $('stopRemoteChatBtn').classList.toggle('hidden', sum.status !== 'working');
    updateActiveChatContextChip(sum);
    renderModelAndHostSelectors();

    // Artifacts bar
    const arts = detail.artifacts || [];
    const bar = $('chatArtifactsBar');
    if (arts.length) {
      bar.classList.remove('hidden');
      bar.innerHTML = arts
        .map((a) => {
          const isImg = a.kind === 'image' || IMAGE_EXT_RE.test(a.fileName || '');
          return `<button type="button" class="filter-chip" data-art-name="${esc(a.fileName)}" data-art-img="${isImg ? '1' : '0'}">${isImg ? '🖼 ' : '📄 '}${esc(a.fileName)}</button>`;
        })
        .join('');
      bar.querySelectorAll('[data-art-name]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const name = btn.dataset.artName;
          if (btn.dataset.artImg === '1') {
            openImageOverlay(name, name, activeConvId);
            return;
          }
          $('overlayTitle').textContent = name;
          $('overlayBody').innerHTML = `<div class="muted-small">Загрузка документа…</div>`;
          $('sidecarOverlay').classList.remove('hidden');
          const artRes = await callBridgeRpc('session.artifact', {
            conversationId: activeConvId,
            fileName: name,
          });
          const body = $('overlayBody');
          body.innerHTML = artRes?.payload?.artifact
            ? renderRichMarkdownText(artRes.payload.artifact.content || '')
            : '<div class="error-inline">Не удалось загрузить артефакт.</div>';
          hydrateImages(body, activeConvId);
        });
      });
    } else {
      bar.classList.add('hidden');
    }

    const visible = (detail.steps || []).filter((s) => s.role !== 'tool_result');
    const sig = `${activeConvId}|${visible.length}|${visible[visible.length - 1]?.seq || 0}|${(visible[visible.length - 1]?.content || '').length}`;
    if (sig === activeChatStepsKey && !forceScroll) return;
    activeChatStepsKey = sig;

    const listEl = $('chatStepsList');
    if (!visible.length) {
      listEl.innerHTML = `<div class="muted-small">Сообщений пока нет.</div>`;
      return;
    }
    listEl.innerHTML = visible
      .map((s) => {
        const imgsHtml = renderImageCards(extractStepImages(s));
        if (s.role === 'user') {
          return `<div class="msg-user">${imgsHtml}${esc(s.content || '')}</div>`;
        }
        const thinkHtml = s.thinking
          ? `<details class="msg-think"><summary>Размышление</summary><div class="msg-think-body">${esc(s.thinking)}</div></details>`
          : '';
        const toolsHtml = (s.toolCalls || [])
          .map((tc) => `<div class="msg-tool">${esc(tc.summary || tc.name)}</div>`)
          .join('');
        const bodyHtml = s.content ? `<div>${renderRichMarkdownText(s.content)}</div>` : '';
        return `<div class="msg-agent">${thinkHtml}${toolsHtml}${imgsHtml}${bodyHtml}</div>`;
      })
      .join('');
    hydrateImages(listEl, activeConvId);
    listEl.scrollTop = listEl.scrollHeight;
  }

  async function refreshRemoteGit() {
    const pid = currentTargetPeerId();
    $('toolsHostLabel').textContent = `(${currentHostLabel()})`;
    $('remoteGitBranch').textContent = 'Загрузка Git…';
    const res = await callBridgeRpc('workspace.status', {
      ...(pid ? { peerId: pid } : {}),
      ...(activeConvId ? { conversationId: activeConvId } : {}),
    });
    const p = res?.payload || {};
    $('remoteGitBranch').textContent = p.branch
      ? `Ветка: ${p.branch} (${(p.files || []).length} изм.)`
      : p.error || 'Git недоступен';
    const filesEl = $('remoteGitFiles');
    filesEl.innerHTML = (p.files || [])
      .map(
        (f) =>
          `<button type="button" class="device-row" style="width:100%;cursor:pointer;color:var(--pane-text)" data-diff-path="${esc(f.path)}">` +
          `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(f.path)}</span>` +
          `<span class="muted-small">${esc(f.status)}</span>` +
          `</button>`,
      )
      .join('');
    filesEl.querySelectorAll('[data-diff-path]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const diffRes = await callBridgeRpc('workspace.diff', {
          ...(pid ? { peerId: pid } : {}),
          ...(activeConvId ? { conversationId: activeConvId } : {}),
          path: btn.dataset.diffPath,
        });
        const out = $('remoteDiffOut');
        out.textContent = diffRes?.payload?.diff || '(пустой diff)';
        out.classList.remove('hidden');
      });
    });
  }

  function formatUptime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    if (s >= 86400) return `${Math.floor(s / 86400)}д ${Math.floor((s % 86400) / 3600)}ч`;
    if (s >= 3600) return `${Math.floor(s / 3600)}ч ${Math.floor((s % 3600) / 60)}м`;
    if (s >= 60) return `${Math.floor(s / 60)}м`;
    return `${s}с`;
  }

  function openContextOverlay() {
    if (!activeConvId) return;
    const sess =
      activeDetail?.summary ||
      (lastStatus?.sessions || []).find((s) => s.id === activeConvId) ||
      null;
    const stats = computeContextStats(sess);
    const fmt = (n) => esc((Number.isFinite(Number(n)) ? Math.round(Number(n)) : 0).toLocaleString('ru-RU'));
    $('overlayTitle').textContent = 'Контекст сессии';
    $('overlayBody').innerHTML =
      `<div class="ctx-overlay-wrap">` +
      `<div class="ctx-stats-grid">` +
      `<span class="ctx-stat-label">Контекст</span><span class="ctx-stat-val">${fmt(stats.ctxTok)} / ${fmt(stats.ctxLimit)}</span>` +
      `<span class="ctx-stat-label">Заполнение</span><span class="ctx-stat-val">${esc(stats.pct)}%</span>` +
      `<span class="ctx-stat-label">Input</span><span class="ctx-stat-val">${fmt(stats.input)}</span>` +
      `<span class="ctx-stat-label">Output</span><span class="ctx-stat-val">${fmt(stats.output)}</span>` +
      `<span class="ctx-stat-label">Cache Read</span><span class="ctx-stat-val">${fmt(stats.cacheRead)}</span>` +
      `</div>` +
      `<span class="ctx-bar ctx-bar-lg"><span class="ctx-bar-fill${stats.tone ? ` ${esc(stats.tone)}` : ''}" style="width:${esc(stats.barPct)}%"></span></span>` +
      (stats.ratio > 0.75
        ? `<div class="ctx-warn-box">Контекст заполнен более чем на 75%. Рекомендуется сжать историю (/compact) или продолжить в новом чате с саммари.</div>`
        : '') +
      `<div id="ctxOverlayMsg" class="muted-small hidden"></div>` +
      `<div class="stack">` +
      `<button type="button" id="ctxOverlayCompactBtn" class="btn-ghost sm">Сжать (/compact)</button>` +
      `<button type="button" id="ctxOverlayHandoffBtn" class="btn-primary sm">Новый чат с саммари</button>` +
      `</div>` +
      `</div>`;
    $('sidecarOverlay').classList.remove('hidden');

    $('ctxOverlayCompactBtn')?.addEventListener('click', async () => {
      const btn = $('ctxOverlayCompactBtn');
      const hBtn = $('ctxOverlayHandoffBtn');
      const convId = activeConvId;
      if (!convId) return;
      if (btn) btn.disabled = true;
      if (hBtn) hBtn.disabled = true;
      $('sidecarOverlay').classList.add('hidden');
      await callBridgeRpc('chat.send', { conversationId: convId, prompt: '/compact' });
      await refreshActiveChat(true);
      void poll();
    });

    $('ctxOverlayHandoffBtn')?.addEventListener('click', async () => {
      const cBtn = $('ctxOverlayCompactBtn');
      const hBtn = $('ctxOverlayHandoffBtn');
      const msgEl = $('ctxOverlayMsg');
      const convId = activeConvId;
      if (!convId) return;
      if (cBtn) cBtn.disabled = true;
      if (hBtn) hBtn.disabled = true;
      if (msgEl) {
        msgEl.className = 'muted-small';
        msgEl.textContent = 'Создание нового чата с саммари…';
        msgEl.classList.remove('hidden');
      }
      try {
        const curSess =
          activeDetail?.summary ||
          (lastStatus?.sessions || []).find((s) => s.id === convId) ||
          null;
        const res = await callBridgeRpc('session.handoff', {
          sourceConversationId: convId,
          targetPeerId: curSess?.isRemotePeer ? (curSess.hostId || '') : '',
          targetWorkspace: curSess?.workspaceHint || '',
          includeSummary: true,
          model: curSess?.model || '',
          turbo: true,
        });
        const payload = res?.payload || {};
        if (!res?.ok || !payload.ok) {
          if (msgEl) {
            msgEl.className = 'error-inline';
            msgEl.textContent = payload?.error || payload?.message || 'Не удалось создать чат с саммари';
          }
          if (cBtn) cBtn.disabled = false;
          if (hBtn) hBtn.disabled = false;
          return;
        }
        $('sidecarOverlay').classList.add('hidden');
        if (payload.targetConversationId) {
          await openCockpitChat(payload.targetConversationId);
        }
        void poll();
      } catch (err) {
        if (msgEl) {
          msgEl.className = 'error-inline';
          msgEl.textContent = err?.message || 'Ошибка при создании чата';
        }
        if (cBtn) cBtn.disabled = false;
        if (hBtn) hBtn.disabled = false;
      }
    });
  }

  function openHandoffOverlay() {
    if (!activeConvId || !lastStatus) return;
    const peers = (lastStatus.lanPeers || []).filter((p) => p.status === 'connected');
    const sourceLabel = currentHostLabel();
    const targetOptions = [
      `<option value="">Этот ПК (${esc(lastStatus.machineName || 'local')})</option>`,
      ...peers.map((p) => `<option value="${esc(p.peerId)}">💻 ${esc(p.machineName)}</option>`),
    ].join('');

    $('overlayTitle').textContent = `Перебросить чат (${sourceLabel})`;
    $('overlayBody').innerHTML = `
      <form id="handoffForm" class="handoff-form">
        <div class="field-label">Целевая машина</div>
        <select id="handoffTargetPeer" class="select-compact">${targetOptions}</select>
        <div class="field-label">Workspace на цели (необязательно)</div>
        <input id="handoffWorkspace" type="text" class="input-compact" placeholder="Оставьте пустым для workspace по умолчанию">
        <label class="handoff-check"><input id="handoffSummaryChk" type="checkbox" checked> Включить краткую сводку чата</label>
        <label class="handoff-check"><input id="handoffPatchChk" type="checkbox"> Приложить git patch изменений</label>
        <div class="field-label">Дополнительная инструкция (необязательно)</div>
        <textarea id="handoffExtraPrompt" rows="3" class="input-compact" placeholder="Например: продолжи реализацию и прогони тесты"></textarea>
        <div id="handoffStatusMsg" class="muted-small hidden"></div>
        <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:4px">
          <button type="button" id="handoffCancelBtn" class="btn-ghost sm">Отмена</button>
          <button type="submit" id="handoffSubmitBtn" class="btn-primary sm">Перебросить</button>
        </div>
      </form>
    `;
    $('sidecarOverlay').classList.remove('hidden');
    $('handoffCancelBtn')?.addEventListener('click', () =>
      $('sidecarOverlay').classList.add('hidden'),
    );
    $('handoffForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = $('handoffSubmitBtn');
      const msgEl = $('handoffStatusMsg');
      submitBtn.disabled = true;
      msgEl.classList.remove('hidden');
      msgEl.className = 'muted-small';
      msgEl.textContent = 'Перенос контекста и запуск нового чата…';
      try {
        const res = await callBridgeRpc('session.handoff', {
          sourceConversationId: activeConvId,
          targetPeerId: $('handoffTargetPeer').value || '',
          targetWorkspace: $('handoffWorkspace').value.trim(),
          includeSummary: $('handoffSummaryChk').checked,
          includeGitPatch: $('handoffPatchChk').checked,
          extraPrompt: $('handoffExtraPrompt').value.trim(),
          turbo: true,
        });
        const payload = res?.payload || {};
        if (!res?.ok || !payload.ok) {
          msgEl.className = 'error-inline';
          msgEl.textContent = payload?.error || payload?.message || 'Не удалось перебросить чат';
          submitBtn.disabled = false;
          return;
        }
        $('sidecarOverlay').classList.add('hidden');
        if (payload.targetConversationId) {
          await openCockpitChat(payload.targetConversationId);
        }
        void poll();
      } catch (err) {
        msgEl.className = 'error-inline';
        msgEl.textContent = err?.message || 'Ошибка при переброске';
        submitBtn.disabled = false;
      }
    });
  }

  function renderPeersTab(st) {
    const peers = st.lanPeers || [];
    const localCommit = st.bridgeHealth?.gitCommit || '';
    $('peersTabCount').textContent = String(peers.length);
    $('pairedPeersCount').textContent = String(peers.length);
    const onlineCount = peers.filter((p) => p.status === 'connected').length;
    const badge = $('peersBadge');
    if (peers.length > 0) {
      badge.textContent = `${onlineCount}/${peers.length} LAN ПК`;
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }

    const listEl = $('pairedPeersList');
    if (!peers.length) {
      listEl.innerHTML = `<div class="muted-small">Нет подключённых LAN-машин. Найдите компьютер выше или введите IP + PIN.</div>`;
      return;
    }
    listEl.innerHTML = peers
      .map((p) => {
        const h = p.health && typeof p.health === 'object' ? p.health : null;
        const isOutdated = Boolean(localCommit && h?.gitCommit && h.gitCommit !== localCommit);
        const rssLabel = h && Number.isFinite(Number(h.rssMb)) ? String(Number(h.rssMb)) : '?';
        const latencyVal =
          p.latencyMs !== null &&
          p.latencyMs !== undefined &&
          p.latencyMs !== '' &&
          Number.isFinite(Number(p.latencyMs))
            ? Number(p.latencyMs)
            : 0;
        const sessionCountVal = Number.isFinite(Number(p.sessionCount))
          ? Math.max(0, Math.floor(Number(p.sessionCount)))
          : 0;
        const healthHtml = h
          ? `<div class="peer-health-line">` +
            (h.gitCommit ? `<span>${esc(h.gitCommit)}</span>` : '') +
            (isOutdated ? ` <span class="badge-warn-xs">⚠ устарел</span>` : '') +
            ` · <span class="${h.ramAlert ? 'badge-danger-xs' : ''}">${esc(rssLabel)} МБ</span>` +
            ` · <span>аптайм ${esc(formatUptime(h.uptimeSec))}</span>` +
            `</div>`
          : '';
        const isUpdating = updatingPeerIds.has(p.peerId);
        const updateBtnHtml =
          h?.canRemoteUpdate === true && p.status === 'connected'
            ? `<button type="button" class="btn-ghost xs" data-update-peer="${esc(p.peerId)}" data-peer-name="${esc(p.machineName)}"${isUpdating ? ' disabled' : ''}>${isUpdating ? 'Обновление…' : 'Обновить мост'}</button>`
            : '';
        return `
      <div class="device-row">
        <div style="min-width:0;flex:1">
          <div class="device-name">
            ${p.status === 'connected' ? '🟢' : p.status === 'connecting' ? '🟡' : '⚪'} ${esc(p.machineName)}
          </div>
          <div class="device-meta">
            ${esc(p.lanUrl)}${latencyVal > 0 ? ` · ${esc(latencyVal)}ms` : ''} · чатов: ${esc(sessionCountVal)}
          </div>
          ${healthHtml}
          ${p.lastError ? `<div class="error-inline">${esc(p.lastError)}</div>` : ''}
        </div>
        <div style="display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end">
          ${updateBtnHtml}
          <button type="button" class="btn-ghost xs" data-open-peer="${esc(p.peerId)}">Чаты</button>
          <button type="button" class="btn-danger-xs" data-remove-peer="${esc(p.peerId)}">Отвязать</button>
        </div>
      </div>`;
      })
      .join('');

    listEl.querySelectorAll('[data-open-peer]').forEach((btn) => {
      btn.addEventListener('click', () => {
        hostFilter = btn.dataset.openPeer;
        inChatView = false;
        $('cockpitChatView').classList.add('hidden');
        $('cockpitSessionsView').classList.remove('hidden');
        switchPaneTab('cockpit');
        if (lastStatus) renderCockpitSessions(lastStatus);
      });
    });
    listEl.querySelectorAll('[data-update-peer]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const peerId = btn.dataset.updatePeer;
        const machineName = btn.dataset.peerName || peerId;
        if (updatingPeerIds.has(peerId)) return;
        if (!window.confirm(`Обновить Antigravity Bridge на «${machineName}» (git pull + install)?`)) {
          return;
        }
        updatingPeerIds.add(peerId);
        btn.disabled = true;
        btn.textContent = 'Обновление…';
        try {
          const res = await callBridgeRpc('peers.update', { peerId });
          const payload = res?.payload || {};
          if (!res?.ok || !payload.ok) {
            window.alert(`Ошибка обновления ${machineName}: ${payload?.error || payload?.message || 'неизвестная ошибка'}`);
          } else {
            window.alert(
              `Мост на «${machineName}» обновлён (${payload.previousCommit || '?'} → ${payload.newCommit || '?'}) и перезапускается.`,
            );
          }
          void poll();
        } catch (err) {
          window.alert(`Ошибка обновления ${machineName}: ${err?.message || 'неизвестная ошибка'}`);
        } finally {
          updatingPeerIds.delete(peerId);
          btn.disabled = false;
          btn.textContent = 'Обновить мост';
          if (lastStatus) renderPeersTab(lastStatus);
        }
      });
    });
    listEl.querySelectorAll('[data-remove-peer]').forEach((btn) => {
      btn.addEventListener('click', () => apiAction({ action: 'removePeer', peerId: btn.dataset.removePeer }));
    });
  }

  function render(st) {
    if (!st || !st.ok) return;
    lastStatus = st;

    $('hostSubtitle').textContent = `${st.machineName} • :${st.port}`;
    $('clientsBadge').textContent = `${st.connectedClients.total} онлайн`;
    $('pinValue').textContent = st.pairing.formattedPin;

    if (st.pairing.pairingUrl !== lastQrUrl) {
      lastQrUrl = st.pairing.pairingUrl;
      $('qrBox').innerHTML = st.pairing.qrSvg;
      $('pairUrlInput').value = st.pairing.pairingUrl;
    }

    // LAN IP Select
    const ipSel = $('lanIpSelect');
    const ips = st.lanInterfaces?.length ? st.lanInterfaces : [{ interface: 'loopback', address: st.lanIp }];
    ipSel.innerHTML = ips
      .map(
        (item) =>
          `<option value="${esc(item.address)}" ${item.address === st.lanIp ? 'selected' : ''}>${esc(item.address)} (${esc(item.interface)})</option>`,
      )
      .join('');

    // Approval Mode
    document.querySelectorAll('.mode-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === st.settings.approvalMode);
    });

    // Cloudflare Status
    const cf = st.cloudflare || {};
    const badge = $('cfStatusBadge');
    if (cf.status === 'connected') {
      badge.textContent = cf.mode === 'cloudflared' ? 'Tunnel Live' : 'CF Edge Live';
      badge.className = 'status-tag online';
    } else if (cf.status === 'connecting') {
      badge.textContent = 'Connecting…';
      badge.className = 'status-tag';
    } else {
      badge.textContent = 'LAN Only';
      badge.className = 'status-tag';
    }

    if (!cfDirty) {
      $('cfModeSelect').value = st.settings.cloudflareMode || 'disabled';
      $('cfUrlInput').value = st.settings.cloudflareEdgeUrl || '';
      $('cfSecretInput').value = st.settings.cloudflareEdgeSecret || '';
      toggleCfInputs();
    }

    const errBox = $('cfErrorText');
    if (cf.lastError) {
      errBox.textContent = cf.lastError;
      errBox.classList.remove('hidden');
    } else {
      errBox.classList.add('hidden');
    }

    // Pending Approvals & Questions (local + federated LAN peers!)
    const pending = st.pendingApprovals || [];
    const questions = st.pendingQuestions || [];
    $('globalAlertsWrap').classList.toggle('hidden', pending.length === 0 && questions.length === 0);

    if (pending.length > 0) {
      $('pendingBox').classList.remove('hidden');
      $('pendingCount').textContent = String(pending.length);
      const allowAllBtn = $('allowAllBtn');
      if (allowAllBtn) {
        allowAllBtn.classList.toggle('hidden', pending.length <= 1);
        allowAllBtn.textContent = `Разрешить всё (${pending.length})`;
      }
      $('pendingList').innerHTML = pending
        .map(
          (a) => `
        <div class="device-row">
          <div style="min-width:0;flex:1">
            <div class="device-name">${a.isRemotePeer ? `<span class="host-pill">💻 ${esc(a.hostName)}</span> ` : ''}${esc(a.toolName)}</div>
            <div class="device-meta">${esc(a.summary)}</div>
          </div>
          <div style="display:flex;gap:5px">
            <button class="btn-danger-xs" data-apr="${esc(a.id)}" data-dec="deny">Deny</button>
            <button class="btn-primary xs" data-apr="${esc(a.id)}" data-dec="allow">Allow</button>
          </div>
        </div>`,
        )
        .join('');
      $('pendingList').querySelectorAll('button[data-apr]').forEach((b) => {
        b.addEventListener('click', () =>
          apiAction({ action: 'decideApproval', id: b.dataset.apr, decision: b.dataset.dec }),
        );
      });
    } else {
      $('pendingBox').classList.add('hidden');
    }

    if (questions.length > 0) {
      $('questionsBox').classList.remove('hidden');
      $('questionsCount').textContent = String(questions.length);
      $('questionsList').innerHTML = questions
        .map((q) => {
          const firstQ = (q.questions || [])[0];
          const opts = firstQ?.options || [];
          return `
            <div class="device-row" style="flex-direction:column;align-items:stretch;gap:6px">
              <div class="device-name">${q.isRemotePeer ? `<span class="host-pill">💻 ${esc(q.hostName)}</span> ` : ''}${esc(firstQ?.question || q.summary || 'Вопрос агента')}</div>
              <div style="display:flex;flex-wrap:wrap;gap:5px">
                ${opts
                  .map(
                    (opt) =>
                      `<button type="button" class="btn-primary xs" data-q-id="${esc(q.id)}" data-q-ans="${esc(opt)}">${esc(opt)}</button>`,
                  )
                  .join('')}
                <button type="button" class="btn-ghost xs" data-q-fwd="${esc(q.id)}">На экран ПК</button>
              </div>
            </div>`;
        })
        .join('');
      $('questionsList').querySelectorAll('[data-q-ans]').forEach((b) => {
        b.addEventListener('click', async () => {
          await callBridgeRpc('question.answer', {
            id: b.dataset.qId,
            answers: [b.dataset.qAns],
          });
          poll();
        });
      });
      $('questionsList').querySelectorAll('[data-q-fwd]').forEach((b) => {
        b.addEventListener('click', async () => {
          await callBridgeRpc('question.forward_desktop', { id: b.dataset.qFwd });
          poll();
        });
      });
    } else {
      $('questionsBox').classList.add('hidden');
    }

    // Pending File Changes
    const changes = st.pendingChanges || [];
    const changesBox = $('changesBox');
    if (changesBox) {
      if (changes.length > 0) {
        changesBox.classList.remove('hidden');
        $('changesCount').textContent = String(changes.length);
        $('changesList').innerHTML = changes
          .map(
            (f) => `
          <div class="device-row">
            <div style="min-width:0;flex:1">
              <div class="device-name" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(f.path)}</div>
              <div class="device-meta">${esc(f.status)} • <span style="color:#10B981">+${Number(f.additions || 0)}</span> <span style="color:#F87171">-${Number(f.deletions || 0)}</span></div>
            </div>
            <div style="display:flex;gap:4px">
              <button class="btn-danger-xs" data-rev-file="${esc(f.path)}">Откатить</button>
              <button class="btn-ghost xs" data-save-file="${esc(f.path)}">ОК</button>
            </div>
          </div>`,
          )
          .join('');
        $('changesList').querySelectorAll('button[data-rev-file]').forEach((b) => {
          b.addEventListener('click', () =>
            apiAction({ action: 'revertChanges', paths: [b.dataset.revFile] }),
          );
        });
        $('changesList').querySelectorAll('button[data-save-file]').forEach((b) => {
          b.addEventListener('click', () =>
            apiAction({ action: 'saveChanges', paths: [b.dataset.saveFile] }),
          );
        });
      } else {
        changesBox.classList.add('hidden');
      }
    }

    // Paired Devices
    const devices = st.pairedDevices || [];
    $('pairedCount').textContent = String(devices.length);
    const liveIds = new Set((st.connectedClients.lanDevices || []).map((d) => d.id));
    $('devicesList').innerHTML = devices.length
      ? devices
          .map(
            (d) => `
        <div class="device-row">
          <div>
            <div class="device-name">${esc(d.name)} ${liveIds.has(d.id) ? '• <span style="color:#10B981">LAN Live</span>' : ''}</div>
            <div class="device-meta">${esc(d.platform)}</div>
          </div>
          <button class="btn-danger-xs" data-revoke="${esc(d.id)}">Отвязать</button>
        </div>`,
          )
          .join('')
      : `<div class="muted-small">Нет привязанных устройств. Отсканируйте QR-код выше.</div>`;
    $('devicesList').querySelectorAll('button[data-revoke]').forEach((btn) => {
      btn.addEventListener('click', () =>
        apiAction({ action: 'revokeDevice', deviceId: btn.dataset.revoke }),
      );
    });

    renderPeersTab(st);
    if (!inChatView) {
      renderCockpitSessions(st);
    } else {
      updateCockpitAttentionCounters(st);
      updateActiveChatContextChip(
        activeDetail?.summary || (st.sessions || []).find((s) => s.id === activeConvId) || null,
      );
      renderModelAndHostSelectors();
    }
  }

  function toggleCfInputs() {
    const mode = $('cfModeSelect').value;
    $('cfWorkerFields').classList.toggle('hidden', mode !== 'edge-worker');
  }

  // Cockpit Events
  $('newRemoteChatBtn')?.addEventListener('click', startNewCockpitChat);
  $('backToSessionsBtn')?.addEventListener('click', () => {
    inChatView = false;
    activeConvId = null;
    activeDetail = null;
    updateActiveChatContextChip(null);
    $('cockpitChatView').classList.add('hidden');
    $('cockpitSessionsView').classList.remove('hidden');
    if (lastStatus) renderCockpitSessions(lastStatus);
  });
  $('chatHostSelect')?.addEventListener('change', (e) => {
    newChatPeerId = e.target.value || '';
    $('activeChatMeta').textContent = `Машина: ${currentHostLabel()}`;
    renderModelAndHostSelectors();
  });
  $('chatTurboBtn')?.addEventListener('click', () => {
    newChatTurbo = !newChatTurbo;
    renderModelAndHostSelectors();
  });
  $('chatModelSelect')?.addEventListener('change', async (e) => {
    const model = e.target.value || '';
    const pid = currentTargetPeerId();
    if (activeConvId) {
      await callBridgeRpc('session.set_model', { conversationId: activeConvId, model });
      await refreshActiveChat(false);
    } else if (pid) {
      await callBridgeRpc('session.set_model', { peerId: pid, model });
    } else {
      await callBridgeRpc('settings.set', { defaultModel: model });
    }
  });
  $('stopRemoteChatBtn')?.addEventListener('click', async () => {
    if (!activeConvId) return;
    await callBridgeRpc('chat.stop', { conversationId: activeConvId });
    await refreshActiveChat(false);
  });
  $('activeChatCtxBtn')?.addEventListener('click', openContextOverlay);
  $('handoffChatBtn')?.addEventListener('click', openHandoffOverlay);
  $('toggleToolsDrawerBtn')?.addEventListener('click', () => {
    const drawer = $('remoteToolsDrawer');
    drawer.classList.toggle('hidden');
    if (!drawer.classList.contains('hidden')) {
      void refreshRemoteGit();
    }
  });
  $('refreshRemoteGitBtn')?.addEventListener('click', () => void refreshRemoteGit());
  $('remoteTermForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const cmd = $('remoteTermInput').value.trim();
    if (!cmd) return;
    const pid = currentTargetPeerId();
    const out = $('remoteTermOut');
    out.textContent = `$ ${cmd}\nВыполнение на ${currentHostLabel()}…`;
    out.classList.remove('hidden');
    const res = await callBridgeRpc('terminal.exec', {
      ...(pid ? { peerId: pid } : {}),
      ...(activeConvId ? { conversationId: activeConvId } : {}),
      command: cmd,
    });
    const p = res?.payload || {};
    out.textContent = `$ ${cmd}\n${p.output || '(пусто)'}\n[exit ${p.exitCode ?? '?'} · ${p.durationMs ?? 0}ms]`;
  });

  $('remotePromptInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      $('remoteChatForm').requestSubmit();
    }
  });

  $('remoteChatForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (sendingPrompt) return;
    const input = $('remotePromptInput');
    const prompt = input.value.trim();
    if (!prompt) return;
    sendingPrompt = true;
    $('remoteSendBtn').disabled = true;
    input.value = '';
    try {
      if (activeConvId) {
        await callBridgeRpc('chat.send', { conversationId: activeConvId, prompt });
        await refreshActiveChat(true);
      } else {
        const res = await callBridgeRpc('chat.new', {
          prompt,
          ...(newChatPeerId ? { peerId: newChatPeerId } : {}),
          model: $('chatModelSelect').value || '',
          turbo: newChatTurbo,
        });
        const newId = res?.payload?.conversationId;
        if (newId) {
          await openCockpitChat(newId);
        }
      }
      void poll();
    } finally {
      sendingPrompt = false;
      $('remoteSendBtn').disabled = false;
    }
  });

  // LAN Peers Discovery & Pairing Events
  $('discoverPeersBtn')?.addEventListener('click', async () => {
    const btn = $('discoverPeersBtn');
    const box = $('discoveredPeersList');
    btn.disabled = true;
    btn.textContent = 'Поиск…';
    box.innerHTML = `<div class="muted-small">Сканирование локальной сети (UDP 7445)…</div>`;
    try {
      const res = await apiAction({ action: 'discoverPeers', timeoutMs: 1200 }, false);
      const found = res?.discovered || [];
      if (!found.length) {
        box.innerHTML = `<div class="muted-small">Других Antigravity Bridge в LAN не найдено. Убедитесь, что на второй машине запущен Antigravity Remote, или введите IP:7443 вручную ниже.</div>`;
      } else {
        box.innerHTML = found
          .map(
            (m) => `
          <div class="device-row">
            <div>
              <div class="device-name">💻 ${esc(m.machineName)} ${m.alreadyPaired ? '• <span style="color:#10B981">Уже привязан</span>' : ''}</div>
              <div class="device-meta">${esc(m.lanUrl)}</div>
            </div>
            <button type="button" class="btn-primary xs" data-pick-lan="${esc(m.lanUrl)}">Выбрать</button>
          </div>`,
          )
          .join('');
        box.querySelectorAll('[data-pick-lan]').forEach((b) => {
          b.addEventListener('click', () => {
            $('peerUrlInput').value = b.dataset.pickLan;
            $('peerPinInput').focus();
          });
        });
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Найти в LAN';
    }
  });

  $('pairPeerBtn')?.addEventListener('click', async () => {
    const msg = $('peerPairMsg');
    msg.classList.remove('hidden');
    msg.className = 'muted-small';
    msg.textContent = 'Подключение к LAN-машине…';
    const res = await apiAction({
      action: 'pairPeer',
      lanUrl: $('peerUrlInput').value.trim(),
      pin: $('peerPinInput').value.trim(),
      pairingInput: $('peerQrInput').value.trim(),
    });
    if (res?.ok) {
      msg.textContent = `Подключено: ${res.peer?.machineName || 'LAN ПК'}`;
      $('peerPinInput').value = '';
      $('peerQrInput').value = '';
    } else {
      msg.className = 'error-inline';
      msg.textContent = res?.error || 'Не удалось выполнить сопряжение';
    }
  });

  // Mobile / Settings Events
  $('rotatePinBtn').addEventListener('click', () => apiAction({ action: 'rotatePin' }));
  $('allowAllBtn')?.addEventListener('click', () =>
    apiAction({ action: 'decideApproval', all: true, decision: 'allow' }),
  );
  $('saveAllChangesBtn')?.addEventListener('click', () => apiAction({ action: 'saveChanges' }));
  $('revertAllChangesBtn')?.addEventListener('click', () =>
    apiAction({ action: 'revertChanges', all: true }),
  );
  $('lanIpSelect').addEventListener('change', (e) => {
    apiAction({ action: 'updateSettings', settings: { preferredLanIp: e.target.value } });
  });
  $('copyUrlBtn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('pairUrlInput').value);
      $('copyUrlBtn').textContent = 'ОК!';
      setTimeout(() => ($('copyUrlBtn').textContent = 'Копия'), 1400);
    } catch {}
  });
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      apiAction({ action: 'updateSettings', settings: { approvalMode: btn.dataset.mode } });
    });
  });
  $('cfModeSelect').addEventListener('change', () => {
    cfDirty = true;
    toggleCfInputs();
  });
  $('cfUrlInput').addEventListener('input', () => (cfDirty = true));
  $('cfSecretInput').addEventListener('input', () => (cfDirty = true));
  $('saveCfBtn').addEventListener('click', async () => {
    cfDirty = false;
    await apiAction({
      action: 'updateSettings',
      settings: {
        cloudflareMode: $('cfModeSelect').value,
        cloudflareEdgeUrl: $('cfUrlInput').value.trim(),
        cloudflareEdgeSecret: $('cfSecretInput').value,
      },
    });
  });

  function renderBridgeMetrics(metrics) {
    const bar = $('bridgeMetricsBar');
    if (!bar) return;
    if (!metrics || !metrics.memory) {
      bar.classList.add('hidden');
      return;
    }
    const rssMb = metrics.ramAlert?.rssMb ?? (metrics.memory.rssBytes / 1048576).toFixed(1);
    const heapMb = (metrics.memory.heapUsedBytes / 1048576).toFixed(1);
    const watchers = metrics.brain?.activeFsWatchers ?? 0;
    const mdnsState = metrics.childProcesses?.mdnsPid ? 'on' : 'off';
    const cfState = metrics.childProcesses?.cloudflaredStatus || 'off';
    const alertActive = Boolean(metrics.ramAlert?.active);
    const prefix = alertActive ? '⚠ RAM ' : '';
    bar.textContent = `${prefix}RSS ${rssMb}MB · Heap ${heapMb}MB · Watchers ${watchers} · dns-sd ${mdnsState} · CF ${cfState}`;
    bar.classList.toggle('alert', alertActive);
    bar.classList.remove('hidden');
  }

  async function poll() {
    try {
      const st = await apiGet('/api/status');
      render(st);
      if (inChatView && activeConvId) {
        await refreshActiveChat(false);
      }
      if (metricsPollCounter % 5 === 0) {
        void callBridgeRpc('host.metrics')
          .then((res) => {
            if (res?.payload?.metrics) renderBridgeMetrics(res.payload.metrics);
          })
          .catch(() => {});
      }
      metricsPollCounter += 1;
    } catch {}
  }

  poll();
  setInterval(poll, 1800);
})();
