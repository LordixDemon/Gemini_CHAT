/**
 * Remote Tool Approval Gatekeeper (`PreToolUse` hook coordinator).
 * Allows the user to approve or block sensitive Antigravity tool executions
 * (`run_command`, `write_file`, `edit_file`) directly from their phone!
 */
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  cleanArgsObject,
  isSafeCommand,
  parseAskQuestionArgs,
  summarizeToolCall,
} from '@agy-remote/protocol';

const MAX_SESSION_STATE_ENTRIES = 500;

function addCappedSet(set, value, max = MAX_SESSION_STATE_ENTRIES) {
  if (set.has(value)) {
    set.delete(value);
  } else if (set.size >= max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

function setCappedMap(map, key, value, max = MAX_SESSION_STATE_ENTRIES) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export class ApprovalGate extends EventEmitter {
  /**
   * @param {{
   *   getMode: () => string,
   *   hasActiveMobileClients: () => boolean,
   *   defaultTimeoutMs?: number,
   *   questionTimeoutMs?: number,
   *   changeTracker?: import('./change-tracker.mjs').ChangeTracker | null,
   *   getDefaultWorkspace?: () => string
   * }} opts
   */
  constructor(opts) {
    super();
    this.getMode = opts.getMode;
    this.hasActiveMobileClients = opts.hasActiveMobileClients;
    this.hasRecentMobileClients = opts.hasRecentMobileClients || opts.hasActiveMobileClients;
    this.getFallbackQuestions = opts.getFallbackQuestions || null;
    this.defaultTimeoutMs = opts.defaultTimeoutMs || 50_000;
    this.questionTimeoutMs = opts.questionTimeoutMs || 165_000;
    this.changeTracker = opts.changeTracker || null;
    this.getDefaultWorkspace = opts.getDefaultWorkspace || (() => '');
    this.pending = new Map(); // id -> { item, resolve, timer }
    this.pendingQuestions = new Map(); // id -> { item, resolve, timer }
    this.history = [];
    this.sessionAllowRules = new Set(); // `${conversationId}:${toolName}`
    this.sessionApprovalModes = new Map(); // conversationId -> mode
    this.turboConversations = new Set(); // conversationId
    this._pendingTurboNewUntilMs = 0;
    this._knownNonTurboIds = new Set();
    this.stoppedConversations = new Map(); // convId ('*' for all) -> expiresAtMs
  }

  /**
   * Sets or clears a per-conversation approval mode override (`observe` | `ask-mobile` | `auto-safe` | `turbo`).
   */
  setSessionApprovalMode(conversationId = '', mode = '') {
    const cleanConv = String(conversationId || '').trim();
    const cleanMode = String(mode || '').trim();
    if (!cleanConv) return { ok: false, error: 'conversationId is required' };
    if (!cleanMode || cleanMode === 'default') {
      this.sessionApprovalModes.delete(cleanConv);
      this.turboConversations.delete(cleanConv);
      return { ok: true, conversationId: cleanConv, mode: '' };
    }
    setCappedMap(this.sessionApprovalModes, cleanConv, cleanMode);
    if (cleanMode === 'turbo') {
      addCappedSet(this.turboConversations, cleanConv);
    } else {
      this.turboConversations.delete(cleanConv);
    }
    return { ok: true, conversationId: cleanConv, mode: cleanMode };
  }

  getSessionApprovalMode(conversationId = '') {
    const clean = String(conversationId || '').trim();
    if (!clean) return '';
    if (this.sessionApprovalModes.has(clean)) {
      return this.sessionApprovalModes.get(clean);
    }
    if (this.turboConversations.has(clean)) return 'turbo';
    return '';
  }

  listSessionApprovalModes() {
    const out = {};
    for (const convId of this.turboConversations) {
      out[convId] = 'turbo';
    }
    for (const [convId, mode] of this.sessionApprovalModes.entries()) {
      out[convId] = mode;
    }
    return out;
  }

  /**
   * Marks a conversation as running in Turbo mode (auto-allows tool calls via hook).
   */
  markConversationTurbo(conversationId = '') {
    const clean = String(conversationId || '').trim();
    if (clean) {
      addCappedSet(this.turboConversations, clean);
      this._knownNonTurboIds.delete(clean);
    }
  }

  /**
   * Arms a brief Turbo grace window right before `chat.new` launches so early PreToolUse hooks
   * firing before `agentapi new-conversation` returns the new ID are still auto-approved.
   */
  armPendingTurboNewSession(ttlMs = 30_000, existingConvIds = []) {
    this._pendingTurboNewUntilMs = Date.now() + ttlMs;
    this._knownNonTurboIds = new Set();
    if (Array.isArray(existingConvIds)) {
      for (const rawId of existingConvIds) {
        const id = String(rawId || '').trim();
        if (id && !this.turboConversations.has(id)) {
          addCappedSet(this._knownNonTurboIds, id);
        }
      }
    }
  }

  /**
   * Sets an immediate mobile Stop/Interrupt latch for `conversationId` and denies any
   * currently pending `PreToolUse` approval or question for that session.
   */
  requestStop(conversationId = '', byDevice = 'Antigravity Mobile') {
    const key = conversationId && conversationId.trim() ? conversationId.trim() : '*';
    const now = Date.now();
    for (const [k, exp] of this.stoppedConversations.entries()) {
      if (exp <= now) {
        this.stoppedConversations.delete(k);
      }
    }
    this.stoppedConversations.set(key, now + 15 * 60_000);

    const matchingIds = [];
    for (const [id, entry] of this.pending.entries()) {
      if (key === '*' || entry.item.conversationId === key) {
        matchingIds.push(id);
      }
    }
    const batch = matchingIds.length > 0
      ? this.decideBatch({
          ids: matchingIds,
          decision: 'deny',
          reason: `Остановлено пользователем с ${byDevice}.`,
          byDevice,
        })
      : { count: 0, resolved: [] };

    let abortedQuestions = 0;
    for (const [qid, qEntry] of [...this.pendingQuestions.entries()]) {
      if (key === '*' || qEntry.item.conversationId === key) {
        clearTimeout(qEntry.timer);
        this.pendingQuestions.delete(qid);
        const record = {
          ...qEntry.item,
          decision: 'deny',
          reason: `Остановлено пользователем с ${byDevice}.`,
          byDevice,
          resolvedAt: Date.now(),
        };
        this._recordHistory(record);
        this.emit('question_resolved', record);
        qEntry.resolve({ decision: 'deny', reason: record.reason });
        abortedQuestions += 1;
      }
    }

    return {
      ok: true,
      conversationId: key,
      abortedApprovals: batch.count,
      abortedQuestions,
    };
  }

  clearStop(conversationId = '') {
    this.stoppedConversations.delete('*');
    if (conversationId) {
      this.stoppedConversations.delete(conversationId);
    }
  }

  isConversationStopped(conversationId = '') {
    const now = Date.now();
    for (const [k, exp] of this.stoppedConversations.entries()) {
      if (exp <= now) {
        this.stoppedConversations.delete(k);
      }
    }
    return (
      this.stoppedConversations.has('*') ||
      (Boolean(conversationId) && this.stoppedConversations.has(conversationId))
    );
  }

  _isConversationStopped(conversationId = '') {
    return this.isConversationStopped(conversationId);
  }

  listPending() {
    return [...this.pending.values()].map((entry) => entry.item);
  }

  listPendingQuestions() {
    return [...this.pendingQuestions.values()].map((entry) => entry.item);
  }

  listHistory(limit = 25) {
    return this.history.slice(-limit).reverse();
  }

  /**
   * Evaluates a `PreToolUse` payload coming from `hooks/gatekeeper.mjs`.
   * Returns an Antigravity-compliant Hook stdout object:
   *   `{ decision: 'allow' | 'deny' | 'ask', reason?: string }`
   */
  async evaluateHook(hookPayload = {}, timeoutMs = undefined) {
    const tc = hookPayload.toolCall || {};
    const toolName = tc.name || 'unknown_tool';
    const args = cleanArgsObject(tc.args);
    const conversationId = hookPayload.conversationId || 'global';
    const sessionModeOverride = this.sessionApprovalModes.get(conversationId) || '';
    const mode = sessionModeOverride || this.getMode() || 'ask-mobile';
    const summary = summarizeToolCall({ name: toolName, args });

    // 0. Mobile Stop/Interrupt latch: immediately abort tool execution so the agent halts its loop cleanly!
    if (this._isConversationStopped(conversationId)) {
      const stopReason =
        'Выполнение остановлено пользователем с телефона (кнопка «Стоп»). Немедленно прекрати вызов инструментов и дождись следующего сообщения пользователя.';
      this._recordHistory({ toolName, summary, conversationId, decision: 'deny (mobile stop)' });
      return { decision: 'deny', reason: stopReason };
    }

    // 0b. Intercept `ask_question` before Desktop blocks on an interactive UI modal so mobile users
    //     can answer directly in real time, returning structured answers back via hook deny-reason.
    if (toolName === 'ask_question') {
      let questions = parseAskQuestionArgs(args);
      if (questions.length === 0 && tc.args) {
        questions = parseAskQuestionArgs(tc.args);
      }
      if (questions.length === 0 && typeof this.getFallbackQuestions === 'function') {
        try {
          const fallback = this.getFallbackQuestions({
            conversationId,
            transcriptPath: hookPayload.transcriptPath || '',
          });
          if (Array.isArray(fallback) && fallback.length > 0) {
            questions = fallback;
          }
        } catch {}
      }
      const hasMobile = Boolean(this.hasRecentMobileClients());
      if (questions.length === 0 || !hasMobile) {
        const argKeys = Object.keys(tc.args || {}).join(',') || 'none';
        const fallbackReason = !hasMobile
          ? 'no mobile client'
          : `empty questions, keys=${argKeys}`;
        this._recordHistory({
          toolName,
          summary,
          conversationId,
          decision: `allow (question desktop fallback: ${fallbackReason})`,
        });
        return { decision: 'allow' };
      }

      const effectiveQTimeoutMs = timeoutMs ?? this.questionTimeoutMs;
      const id = `qst_${randomBytes(6).toString('hex')}`;
      const now = Date.now();
      const item = {
        id,
        conversationId,
        toolName,
        summary,
        questions,
        createdAt: now,
        expiresAt: now + effectiveQTimeoutMs,
      };

      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pendingQuestions.delete(id);
          const resolved = {
            ...item,
            decision: 'allow',
            reason: 'Timed out waiting for mobile answer; falling back to Desktop UI.',
            resolvedAt: Date.now(),
          };
          this._recordHistory(resolved);
          this.emit('question_resolved', resolved);
          resolve({ decision: 'allow' });
        }, effectiveQTimeoutMs);

        this.pendingQuestions.set(id, { item, resolve, timer });
        this.emit('question_requested', item);
      });
    }

    const effectiveTimeoutMs = timeoutMs ?? this.defaultTimeoutMs;

    const fileCheck =
      this.changeTracker && (toolName === 'write_file' || toolName === 'edit_file')
        ? this.changeTracker.classifyFileTool(hookPayload, this.getDefaultWorkspace())
        : null;

    // 1. Native Antigravity-style non-blocking workspace file staging:
    //    Snapshot pre-edit baseline and let workspace / brain artifact writes proceed immediately
    //    (without forcing Desktop or Mobile per-file modal popups!). Users review the unified
    //    changed-files list and tap "Save All" or "Revert".
    if (fileCheck?.kind === 'artifact') {
      this._recordHistory({ toolName, summary, conversationId, decision: 'allow (artifact)' });
      return {
        decision: 'allow',
        reason: 'Auto-approved Antigravity session artifact.',
      };
    }
    if (fileCheck?.kind === 'workspace') {
      this.changeTracker.captureBeforeWrite({
        ...fileCheck,
        conversationId,
        hookPayload,
      });
      this._recordHistory({ toolName, summary, conversationId, decision: 'allow (staged)' });
      return {
        decision: 'allow',
        reason: 'Staged in Antigravity Remote Pending Changes.',
      };
    }

    // 1b. Turbo mode (global or per-conversation from mobile New Turbo Chat): auto-approve tools
    const isPendingNewTurbo =
      Date.now() < this._pendingTurboNewUntilMs &&
      conversationId &&
      conversationId !== 'global' &&
      !this._knownNonTurboIds.has(conversationId);
    if (isPendingNewTurbo) {
      addCappedSet(this.turboConversations, conversationId);
    }
    if (mode === 'turbo' || this.turboConversations.has(conversationId)) {
      this._recordHistory({ toolName, summary, conversationId, decision: 'allow (turbo)' });
      return {
        decision: 'allow',
        reason: 'Auto-approved in Turbo mode by Antigravity Remote.',
      };
    }

    // 2. Observe mode: never hold up execution; emit live telemetry only
    if (mode === 'observe') {
      this._recordHistory({ toolName, summary, conversationId, decision: 'ask (observe)' });
      return { decision: 'ask' };
    }

    // 3. Session-scoped "Always Allow" granted earlier from mobile
    const ruleKey = `${conversationId}:${toolName}`;
    if (this.sessionAllowRules.has(ruleKey)) {
      this._recordHistory({ toolName, summary, conversationId, decision: 'allow (session rule)' });
      return {
        decision: 'allow',
        reason: `Allowed by mobile session rule for ${toolName}.`,
      };
    }

    // 4. Auto-safe mode: automatically allow verified read/test commands
    if (mode === 'auto-safe' && toolName === 'run_command' && isSafeCommand(args.CommandLine)) {
      this._recordHistory({ toolName, summary, conversationId, decision: 'allow (auto-safe)' });
      return {
        decision: 'allow',
        reason: 'Auto-approved safe read/test command by Antigravity Remote.',
      };
    }

    // 5. If no mobile device is actively connected, fall back immediately to desktop 'ask'
    if (!this.hasActiveMobileClients()) {
      return { decision: 'ask' };
    }

    // 6. Hold hook & push real-time interactive approval request to mobile clients
    const id = `apr_${randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const item = {
      id,
      conversationId,
      toolName,
      summary,
      args,
      cwd: hookPayload.cwd || (hookPayload.workspacePaths && hookPayload.workspacePaths[0]) || '',
      createdAt: now,
      expiresAt: now + effectiveTimeoutMs,
    };

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this._recordHistory({ ...item, decision: 'timeout_fallback_ask' });
        this.emit('approval_resolved', { id, decision: 'ask', reason: 'Timed out waiting for mobile' });
        resolve({ decision: 'ask' });
      }, effectiveTimeoutMs);

      this.pending.set(id, { item, resolve, timer });
      this.emit('approval_requested', item);
    });
  }

  /**
   * Resolves a pending intercepted `ask_question` hook using answers supplied from mobile.
   * Returns `{ decision: 'deny', reason }` to the hook so Desktop does not pop up an extra modal
   * and the agent immediately receives all answers to continue without re-asking.
   * @param {{ id: string, answers?: string[], formattedText?: string, byDevice?: string }} input
   */
  answerQuestion(input = {}) {
    const entry = this.pendingQuestions.get(input?.id);
    if (!entry) {
      return { ok: false, error: 'Pending question not found or already resolved.' };
    }

    clearTimeout(entry.timer);
    this.pendingQuestions.delete(input.id);

    const byDevice = input.byDevice || 'Antigravity Mobile';
    const answersList = Array.isArray(input.answers)
      ? input.answers.map((a) => String(a ?? '').trim())
      : [];
    let answerBlock = String(input.formattedText || '').trim();
    if (!answerBlock) {
      answerBlock = entry.item.questions
        .map((q, idx) => `Q${idx + 1} (${q.question}): ${answersList[idx] || '—'}`)
        .join('\n');
    }

    const reason =
      `Ответы пользователя получены с ${byDevice} (интерактивная форма):\n` +
      `${answerBlock}\n` +
      'НЕ вызывай ask_question повторно для этих вопросов — считай их отвеченными и сразу продолжай выполнение с учётом ответов выше.';

    const record = {
      ...entry.item,
      decision: 'deny',
      answers: answersList,
      reason,
      byDevice,
      resolvedAt: Date.now(),
    };
    this._recordHistory(record);
    this.emit('question_resolved', record);
    entry.resolve({ decision: 'deny', reason });

    return { ok: true, resolved: record };
  }

  /**
   * Lets a pending `ask_question` proceed natively to Desktop IDE UI (`decision: 'allow'`).
   * @param {{ id: string, byDevice?: string }} input
   */
  forwardQuestionToDesktop(input = {}) {
    const entry = this.pendingQuestions.get(input?.id);
    if (!entry) {
      return { ok: false, error: 'Pending question not found or already resolved.' };
    }

    clearTimeout(entry.timer);
    this.pendingQuestions.delete(input.id);

    const byDevice = input.byDevice || 'Antigravity Mobile';
    const record = {
      ...entry.item,
      decision: 'allow',
      reason: `Forwarded to Desktop IDE by ${byDevice}.`,
      byDevice,
      resolvedAt: Date.now(),
    };
    this._recordHistory(record);
    this.emit('question_resolved', record);
    entry.resolve({ decision: 'allow' });

    return { ok: true, resolved: record };
  }

  /**
   * Resolves a pending approval from a mobile user's tap.
   * @param {{ id: string, decision: 'allow' | 'allow_session' | 'deny' | 'ask', reason?: string, byDevice?: string }} input
   */
  decide(input) {
    const entry = this.pending.get(input?.id);
    if (!entry) return { ok: false, error: 'Approval request not found or already resolved.' };

    clearTimeout(entry.timer);
    this.pending.delete(input.id);

    let hookDecision = 'ask';
    let reason = input.reason || '';

    if (input.decision === 'allow' || input.decision === 'allow_session') {
      hookDecision = 'allow';
      if (input.decision === 'allow_session') {
        addCappedSet(this.sessionAllowRules, `${entry.item.conversationId}:${entry.item.toolName}`);
      }
      reason = reason || `Approved remotely via ${input.byDevice || 'Antigravity Mobile'}.`;
    } else if (input.decision === 'deny') {
      hookDecision = 'deny';
      reason = reason || `Blocked remotely via ${input.byDevice || 'Antigravity Mobile'}.`;
    }

    const record = {
      ...entry.item,
      decision: hookDecision,
      reason,
      byDevice: input.byDevice || 'mobile',
      resolvedAt: Date.now(),
    };
    this._recordHistory(record);
    this.emit('approval_resolved', record);
    entry.resolve({ decision: hookDecision, reason });

    return { ok: true, resolved: record };
  }

  /**
   * Resolves multiple (or all) pending approvals in one tap ("Сохранить всё / Разрешить всё").
   * @param {{ ids?: string[], decision: 'allow' | 'allow_session' | 'deny' | 'ask', reason?: string, byDevice?: string }} [input]
   */
  decideBatch(input = {}) {
    const targetIds =
      Array.isArray(input?.ids) && input.ids.length > 0
        ? input.ids
        : [...this.pending.keys()];
    const resolved = [];
    for (const id of targetIds) {
      const res = this.decide({
        id,
        decision: input.decision,
        reason: input.reason,
        byDevice: input.byDevice,
      });
      if (res.ok && res.resolved) {
        resolved.push(res.resolved);
      }
    }
    return { ok: true, count: resolved.length, resolved };
  }

  _recordHistory(entry) {
    this.history.push({ ...entry, ts: Date.now() });
    if (this.history.length > 100) this.history.shift();
  }
}

