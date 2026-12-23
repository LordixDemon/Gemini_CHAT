/**
 * Pure transcript parsing, deduplication, hydration, and status helpers for `BrainWatcher`.
 */
import { basename } from 'node:path';
import {
  cleanArgsObject,
  extractRemoteSystemPrompt,
  extractUserPrompt,
  parseAskQuestionAnswers,
  parseAskQuestionArgs,
  summarizeToolCall,
} from '@agy-remote/protocol';
import { getImageMimeType, normalizeFileUriOrPath } from './internal-helpers.mjs';

const MAX_PENDING_DELTA_STEPS = 200;
const MAX_RECENT_USER_STEPS = 8;
const ACTIVE_WS_RE = /Active Workspaces:\s*\r?\n-\s*([^\r\n]+)/;

/**
 * Infers approximate token context limit from a model identifier.
 */
export function inferModelContextLimit(modelId = '') {
  const m = String(modelId || '').trim().toLowerCase();
  if (m.includes('claude')) return 200_000;
  if (m.includes('gpt-oss') || /^o[134](?:[-_]|$)/.test(m)) return 128_000;
  return 1_000_000;
}

export function extractStepMedia(obj) {
  const raw = Array.isArray(obj?.media) ? obj.media : [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rawUri =
      typeof item.uri === 'string'
        ? item.uri
        : typeof item.path === 'string'
          ? item.path
          : '';
    const filePath = normalizeFileUriOrPath(rawUri);
    const mimeType =
      (typeof item.mime_type === 'string' && item.mime_type.trim()) ||
      (typeof item.mimeType === 'string' && item.mimeType.trim()) ||
      getImageMimeType(filePath);
    if (!filePath && !rawUri) continue;
    if (mimeType && !mimeType.toLowerCase().startsWith('image/')) continue;
    if (!mimeType && !getImageMimeType(filePath)) continue;
    out.push({
      uri: rawUri || filePath,
      path: filePath,
      fileName: basename(filePath || rawUri),
      mimeType: mimeType || 'image/png',
    });
  }
  return out;
}

export function normalizePromptForDedup(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim();
}

export function compactToolArgs(cleanArgs) {
  if (!cleanArgs || typeof cleanArgs !== 'object' || Array.isArray(cleanArgs)) {
    return {};
  }
  const out = {};
  const keys = Object.keys(cleanArgs);
  const limit = Math.min(keys.length, 16);
  for (let i = 0; i < limit; i++) {
    const k = keys[i];
    const v = cleanArgs[k];
    if (v === null || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    } else if (typeof v === 'string') {
      out[k] = v.length > 512 ? `${v.slice(0, 512)}…` : v;
    } else if (typeof v === 'object') {
      try {
        out[k] = JSON.stringify(v).length <= 1024 ? v : '[omitted]';
      } catch {
        out[k] = '[omitted]';
      }
    }
  }
  return out;
}

export function mergeDeltaSteps(prevPending, updatedSteps, appendedSteps) {
  const bySeq = new Map();
  const push = (list) => {
    if (!Array.isArray(list)) return;
    for (const s of list) {
      if (s && Number.isFinite(s.seq)) {
        bySeq.set(s.seq, s);
      }
    }
  };
  push(prevPending);
  push(appendedSteps);
  push(updatedSteps);
  const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return merged.length > MAX_PENDING_DELTA_STEPS
    ? merged.slice(-MAX_PENDING_DELTA_STEPS)
    : merged;
}

/**
 * Checks whether an incoming Antigravity prompt duplicates a recently recorded mobile prompt
 * even when an intermediate tool-call / planner step appeared between `SYSTEM_MESSAGE` and its
 * `SYSTEM_SDK` echo. Matches 1-to-1 using `dedupConsumed`.
 */
export function findRecentMobileMirrorStep(
  lastVisibleStepRef,
  recentMobileUserSteps,
  normalizedPrompt,
  curTs,
  { isSystemSdk = false } = {},
) {
  if (
    lastVisibleStepRef &&
    lastVisibleStepRef.role === 'user' &&
    !lastVisibleStepRef.dedupConsumed &&
    (lastVisibleStepRef.source === 'mobile' || isSystemSdk) &&
    lastVisibleStepRef.normalizedContent === normalizedPrompt &&
    Math.abs(curTs - lastVisibleStepRef.createdAtMs) <= 120_000
  ) {
    return lastVisibleStepRef;
  }

  if (!isSystemSdk) return null;

  for (let k = recentMobileUserSteps.length - 1; k >= 0; k--) {
    const rec = recentMobileUserSteps[k];
    if (Math.abs(curTs - rec.createdAtMs) > 120_000) break;
    if (
      !rec.dedupConsumed &&
      rec.source === 'mobile' &&
      rec.normalizedContent === normalizedPrompt
    ) {
      return rec;
    }
  }
  return null;
}

export function isStepTruncated(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj.truncated_fields) && obj.truncated_fields.length > 0) {
    return true;
  }
  if (typeof obj.content === 'string' && obj.content.includes('<truncated ')) {
    return true;
  }
  if (typeof obj.thinking === 'string' && obj.thinking.includes('<truncated ')) {
    return true;
  }
  if (Array.isArray(obj.tool_calls)) {
    for (const tc of obj.tool_calls) {
      if (tc?.name === 'ask_question') {
        const rawArgs = tc.args ? JSON.stringify(tc.args) : '';
        if (rawArgs.includes('<truncated ')) return true;
      }
    }
  }
  return false;
}

export function mergeFullFields(compactObj, fullObj) {
  if (typeof fullObj.content === 'string') {
    compactObj.content = fullObj.content;
  }
  if (typeof fullObj.thinking === 'string') {
    compactObj.thinking = fullObj.thinking;
  }
  if (Array.isArray(fullObj.tool_calls)) {
    compactObj.tool_calls = fullObj.tool_calls;
  }
}

export function mapPlannerToolCalls(rawTools, convDirNorm, state = null, inferWorkspaceRoot = null) {
  let hasQuestionPrompt = false;
  const toolCalls = rawTools.map((tc) => {
    const cleanArgs = cleanArgsObject(tc.args);
    if (state && tc.name === 'invoke_subagent') {
      state.pendingSubagentOutputScan = true;
    }
    const p =
      cleanArgs.Path ||
      cleanArgs.TargetFile ||
      cleanArgs.DirectoryPath ||
      cleanArgs.SearchPath ||
      '';
    const normPath = typeof p === 'string' ? p.replace(/\\/g, '/') : '';
    if (state && !state.workspaceHint && normPath.length > 3 && typeof inferWorkspaceRoot === 'function') {
      const inferred = inferWorkspaceRoot(normPath);
      if (inferred) state.workspaceHint = inferred;
    }

    let artifactFileName;
    let artifactSummary;
    if (
      (tc.name === 'write_file' || tc.name === 'edit_file') &&
      normPath.toLowerCase().endsWith('.md') &&
      (normPath.startsWith(`${convDirNorm}/`) || Boolean(cleanArgs.ArtifactMetadata))
    ) {
      const base = basename(normPath);
      if (base && !base.startsWith('.')) {
        artifactFileName = base;
        const rawMeta = cleanArgs.ArtifactMetadata;
        if (rawMeta && typeof rawMeta === 'object' && typeof rawMeta.Summary === 'string') {
          artifactSummary = rawMeta.Summary;
        } else if (typeof rawMeta === 'string') {
          try {
            const parsedMeta = JSON.parse(rawMeta);
            if (typeof parsedMeta?.Summary === 'string') {
              artifactSummary = parsedMeta.Summary;
            }
          } catch {}
        }
      }
    }

    let questionPrompt;
    if (tc.name === 'ask_question') {
      const parsedQuestions = parseAskQuestionArgs(cleanArgs);
      if (parsedQuestions.length > 0) {
        hasQuestionPrompt = true;
        questionPrompt = {
          questions: parsedQuestions,
          answers: [],
          answered: false,
        };
      }
    }

    const summary = summarizeToolCall(tc);
    const outTc = {
      name: tc.name || 'tool',
      summary,
      args: compactToolArgs(cleanArgs),
    };
    if (artifactFileName) outTc.artifactFileName = artifactFileName;
    if (artifactSummary) outTc.artifactSummary = artifactSummary;
    if (questionPrompt) outTc.questionPrompt = questionPrompt;
    return outTc;
  });
  return { toolCalls, hasQuestionPrompt };
}

export function applyHydratedFullObj(
  existingStep,
  fullObj,
  convDirNorm,
  { canReopenPendingQuestion = false, resolvedAnswers = [] } = {},
) {
  const clonedStep = { ...existingStep };
  let reopenedQuestion = false;
  const fullType = fullObj?.type || '';

  if (fullType === 'USER_INPUT' && !String(fullObj.content || '').includes('[Message] timestamp=')) {
    clonedStep.content = extractUserPrompt(fullObj.content || '');
  } else if (fullType === 'SYSTEM_MESSAGE' || fullType === 'USER_INPUT') {
    const remote = extractRemoteSystemPrompt(fullObj.content || '');
    if (remote) {
      clonedStep.content = remote;
    }
  } else if (fullType === 'PLANNER_RESPONSE') {
    if (typeof fullObj.content === 'string') {
      clonedStep.content = fullObj.content.trim();
    }
    if (typeof fullObj.thinking === 'string') {
      clonedStep.thinking = fullObj.thinking.trim();
    }
    if (Array.isArray(fullObj.tool_calls)) {
      const { toolCalls, hasQuestionPrompt } = mapPlannerToolCalls(
        fullObj.tool_calls,
        convDirNorm,
      );
      const existingPrompts = Array.isArray(existingStep.toolCalls)
        ? existingStep.toolCalls.filter((tc) => tc?.questionPrompt)
        : [];
      let promptIdx = 0;
      clonedStep.toolCalls = toolCalls.map((tc) => {
        if (!tc.questionPrompt) return tc;
        const prevTc = existingPrompts[promptIdx++] || null;
        if (!canReopenPendingQuestion) {
          return {
            ...tc,
            questionPrompt: {
              ...tc.questionPrompt,
              answered: true,
              answers: prevTc?.questionPrompt?.answers?.length
                ? prevTc.questionPrompt.answers
                : (Array.isArray(resolvedAnswers) ? resolvedAnswers : []),
            },
          };
        }
        return tc;
      });
      if (canReopenPendingQuestion && hasQuestionPrompt) {
        reopenedQuestion = true;
      }
    }
  }

  return { clonedStep, reopenedQuestion };
}

function resolvePendingQuestion(ctx, answers = []) {
  if (!ctx.pendingQuestionStep) return;
  const targetStep = ctx.pendingQuestionStep;
  if (!Array.isArray(targetStep.toolCalls)) {
    ctx.pendingQuestionStep = null;
    return;
  }
  const resolvedAnswers = Array.isArray(answers)
    ? answers.filter((a) => typeof a === 'string')
    : [];
  const nextToolCalls = targetStep.toolCalls.map((tc) => {
    if (!tc?.questionPrompt) return tc;
    return {
      ...tc,
      questionPrompt: {
        ...tc.questionPrompt,
        answered: true,
        answers:
          resolvedAnswers.length > 0 ? resolvedAnswers : (tc.questionPrompt.answers || []),
      },
    };
  });
  const clonedStep = { ...targetStep, toolCalls: nextToolCalls };
  if (ctx.activeVisibleList.length > 0) {
    const vIdx = ctx.activeVisibleList.findIndex((s) => s.seq === clonedStep.seq);
    if (vIdx !== -1) {
      ctx.activeVisibleList[vIdx] = clonedStep;
    }
  }
  if (ctx.continuing) {
    ctx.updatedSteps.push(clonedStep);
  }
  ctx.pendingQuestionStep = null;
}

function recordVisibleUserRef(ctx, userStep, createdAt) {
  const rec = {
    seq: userStep.seq,
    role: 'user',
    source: userStep.source || '',
    content: userStep.content,
    normalizedContent: normalizePromptForDedup(userStep.content),
    createdAtMs: Date.parse(createdAt) || 0,
    dedupConsumed: false,
  };
  ctx.recentMobileUserSteps.push(rec);
  if (ctx.recentMobileUserSteps.length > MAX_RECENT_USER_STEPS) {
    ctx.recentMobileUserSteps.shift();
  }
  ctx.lastVisibleStepRef = rec;
}

function emitStep(ctx, stepObj, meta, callbacks, { hasToolCalls = false, isOrphanBgTaskNotice = false } = {}) {
  ctx.lastStepMeta = {
    role: stepObj.role,
    type: stepObj.type,
    status: stepObj.status,
    createdAt: stepObj.createdAt,
    hasToolCalls,
    isOrphanBgTaskNotice,
  };
  if (stepObj.role !== 'tool_result') {
    if (stepObj.role === 'user') {
      recordVisibleUserRef(ctx, stepObj, meta.createdAt);
    } else {
      ctx.lastVisibleStepRef = { role: stepObj.role, dedupConsumed: true };
    }
    callbacks.onVisibleStep?.(stepObj, meta.rawIdx, meta.type, meta.stepIndex, meta.createdAt);
  }
}

export function handleUserInputEntry(ctx, obj, meta, callbacks) {
  const { seq, stepIndex, type, createdAt } = meta;
  resolvePendingQuestion(ctx, []);
  callbacks.onInvalidateAsk?.([]);
  if (!ctx.workspaceHint && typeof obj.content === 'string') {
    const wsMatch = ACTIVE_WS_RE.exec(obj.content);
    if (wsMatch?.[1]) {
      ctx.workspaceHint = wsMatch[1].trim().replace(/\\/g, '/').replace(/\/+$/, '');
    }
  }
  const cleanPrompt = extractUserPrompt(obj.content || '');
  if (!ctx.title && cleanPrompt) {
    ctx.title = cleanPrompt.split('\n')[0].slice(0, 90);
  }
  const curTs = Date.parse(createdAt) || 0;
  const normalizedPrompt = normalizePromptForDedup(cleanPrompt);
  const mirroredStep = findRecentMobileMirrorStep(
    ctx.lastVisibleStepRef,
    ctx.recentMobileUserSteps,
    normalizedPrompt,
    curTs,
    { isSystemSdk: obj.source === 'SYSTEM_SDK' },
  );
  if (mirroredStep) {
    mirroredStep.dedupConsumed = true;
    emitStep(ctx, {
      seq,
      stepIndex,
      role: 'tool_result',
      type,
      status: obj.status || 'DONE',
      createdAt,
      content: cleanPrompt,
    }, meta, callbacks);
  } else {
    const userStep = {
      seq,
      stepIndex,
      role: 'user',
      type,
      status: obj.status || 'DONE',
      createdAt,
      content: cleanPrompt,
    };
    const userMedia = extractStepMedia(obj);
    if (userMedia.length > 0) {
      userStep.media = userMedia;
    }
    if (obj.source === 'SYSTEM_SDK') {
      userStep.source = 'mobile';
    }
    emitStep(ctx, userStep, meta, callbacks);
    ctx.lastActivity = 'User prompt received';
  }
}

export function handleSystemMessageEntry(ctx, obj, meta, callbacks) {
  const { seq, stepIndex, type, createdAt } = meta;
  const remotePrompt = extractRemoteSystemPrompt(obj.content || '');
  if (remotePrompt) {
    resolvePendingQuestion(ctx, []);
    callbacks.onInvalidateAsk?.([]);
    if (!ctx.title) {
      ctx.title = remotePrompt.split('\n')[0].slice(0, 90);
    }
    const curTs = Date.parse(createdAt) || 0;
    const normalizedRemote = normalizePromptForDedup(remotePrompt);
    const duplicateStep = findRecentMobileMirrorStep(
      ctx.lastVisibleStepRef,
      ctx.recentMobileUserSteps,
      normalizedRemote,
      curTs,
      { isSystemSdk: true },
    );
    if (duplicateStep) {
      duplicateStep.dedupConsumed = true;
      emitStep(ctx, {
        seq,
        stepIndex,
        role: 'tool_result',
        type,
        status: obj.status || 'DONE',
        createdAt,
        content: remotePrompt,
      }, meta, callbacks);
    } else {
      emitStep(ctx, {
        seq,
        stepIndex,
        role: 'user',
        type: 'USER_INPUT',
        source: 'mobile',
        status: obj.status || 'DONE',
        createdAt,
        content: remotePrompt,
      }, meta, callbacks);
      ctx.lastActivity = 'Mobile prompt received';
    }
  } else {
    if (ctx.pendingSubagentOutputScan) {
      ctx.scanSubagentIds?.(obj.content, ctx.convId);
    }
    const snippet = typeof obj.content === 'string' ? obj.content.slice(0, 1200) : '';
    emitStep(
      ctx,
      {
        seq,
        stepIndex,
        role: 'tool_result',
        type,
        status: obj.status || 'DONE',
        createdAt,
        content: snippet,
      },
      meta,
      callbacks,
      {
        isOrphanBgTaskNotice: type === 'SYSTEM_MESSAGE' && snippet.includes('finished with result:'),
      },
    );
  }
}

export function handlePlannerResponseEntry(ctx, obj, meta, callbacks) {
  const { rawIdx, seq, stepIndex, type, createdAt } = meta;
  resolvePendingQuestion(ctx, []);
  callbacks.onInvalidateAsk?.([]);
  if (typeof obj.model === 'string') {
    const mClean = obj.model.trim();
    if (mClean && mClean !== '\\') {
      ctx.lastModel = mClean;
    }
  }
  const rawTools = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
  const plannerState = { pendingSubagentOutputScan: false, workspaceHint: ctx.workspaceHint };
  const { toolCalls, hasQuestionPrompt } = mapPlannerToolCalls(
    rawTools,
    ctx.convDirNorm,
    plannerState,
    ctx.inferWorkspaceRoot,
  );
  ctx.pendingSubagentOutputScan = plannerState.pendingSubagentOutputScan;
  ctx.workspaceHint = plannerState.workspaceHint;

  if (toolCalls.length > 0) {
    ctx.lastActivity = toolCalls[toolCalls.length - 1].summary;
  } else if (obj.content) {
    ctx.lastActivity = 'Replied';
  }

  const inTok = Number(obj.input_tokens) || 0;
  const outTok = Number(obj.output_tokens) || 0;
  const cacheTok =
    Number(obj.cache_read_input_tokens ?? obj.cache_read_tokens ?? obj.cached_tokens) || 0;
  ctx.totalInputTokens += inTok;
  ctx.totalOutputTokens += outTok;
  ctx.totalCacheReadTokens += cacheTok;
  if (inTok + cacheTok > 0) {
    ctx.contextTokens = inTok + cacheTok;
  }

  const plannerMedia = extractStepMedia(obj);
  const assistantStep = {
    seq,
    stepIndex,
    role: 'assistant',
    type,
    status: obj.status || 'DONE',
    createdAt,
    thinking: typeof obj.thinking === 'string' ? obj.thinking.trim() : '',
    content: typeof obj.content === 'string' ? obj.content.trim() : '',
    toolCalls,
    ...(plannerMedia.length > 0 ? { media: plannerMedia } : {}),
    tokens: {
      input: inTok,
      output: outTok,
      cacheRead: cacheTok,
    },
  };
  emitStep(ctx, assistantStep, meta, callbacks, { hasToolCalls: toolCalls.length > 0 });
  if (hasQuestionPrompt) {
    ctx.pendingQuestionStep = assistantStep;
  } else if (
    callbacks.onTruncatedAsk &&
    isStepTruncated(obj) &&
    rawTools.some((tc) => tc?.name === 'ask_question')
  ) {
    callbacks.onTruncatedAsk(assistantStep, {
      rawIdx,
      seq,
      stepIndex,
      type,
      createdAt,
    });
  }
}

export function handleToolResultEntry(ctx, obj, meta, callbacks) {
  const { seq, stepIndex, type, createdAt } = meta;
  if (
    typeof obj.content === 'string' &&
    (ctx.pendingQuestionStep !== null || callbacks.hasPendingTruncatedAsk?.())
  ) {
    const parsedAnswers = parseAskQuestionAnswers(obj.content);
    if (parsedAnswers.some((a) => a.trim().length > 0)) {
      if (ctx.pendingQuestionStep !== null) {
        resolvePendingQuestion(ctx, parsedAnswers);
      }
      callbacks.onInvalidateAsk?.(parsedAnswers);
    }
  }
  if (ctx.pendingSubagentOutputScan) {
    ctx.scanSubagentIds?.(obj.content, ctx.convId);
  }
  const media = extractStepMedia(obj);
  const snippet = typeof obj.content === 'string' ? obj.content.slice(0, 1200) : '';
  if (media.length > 0) {
    ctx.lastActivity = media.length === 1 ? `Image: ${media[0].fileName}` : `${media.length} images`;
    emitStep(ctx, {
      seq,
      stepIndex,
      role: 'assistant',
      type: type && type !== 'GENERIC' ? type : 'GENERATED_MEDIA',
      status: obj.status || 'DONE',
      createdAt,
      thinking: '',
      content: snippet,
      toolCalls: [],
      media,
    }, meta, callbacks);
  } else {
    emitStep(
      ctx,
      {
        seq,
        stepIndex,
        role: 'tool_result',
        type,
        status: obj.status || 'DONE',
        createdAt,
        content: snippet,
      },
      meta,
      callbacks,
      {
        isOrphanBgTaskNotice: type === 'SYSTEM_MESSAGE' && snippet.includes('finished with result:'),
      },
    );
  }
}

export function processTranscriptEntry(ctx, obj, rawIdx, callbacks = {}) {
  if (!ctx.sawFirstObj) {
    ctx.sawFirstObj = true;
    ctx.isUserRoot = Boolean(
      (obj.type === 'USER_INPUT' &&
        !String(obj.content || '').includes('[Message] timestamp=')) ||
        Boolean(extractRemoteSystemPrompt(obj.content || '')),
    );
    ctx.isSubagentStart = Boolean(
      !ctx.isUserRoot &&
        (obj.type === 'SYSTEM_MESSAGE' ||
          obj.source === 'SYSTEM' ||
          Number(obj.step_index) > 0 ||
          (obj.type === 'USER_INPUT' &&
            String(obj.content || '').includes('[Message] timestamp='))),
    );
    if (ctx.isSubagentStart) {
      ctx.markSubagentId?.(ctx.convId);
    }
  }

  const type = obj.type || 'GENERIC';
  const seq = ctx.stepCount;
  const stepIndex = Number.isFinite(obj.step_index) ? obj.step_index : seq;
  const createdAt = obj.created_at || new Date(ctx.stMtimeMs).toISOString();
  ctx.stepCount += 1;

  const meta = { rawIdx, seq, stepIndex, type, createdAt };

  if (type === 'USER_INPUT' && !String(obj.content || '').includes('[Message] timestamp=')) {
    handleUserInputEntry(ctx, obj, meta, callbacks);
  } else if (type === 'SYSTEM_MESSAGE' || type === 'USER_INPUT') {
    handleSystemMessageEntry(ctx, obj, meta, callbacks);
  } else if (type === 'PLANNER_RESPONSE') {
    handlePlannerResponseEntry(ctx, obj, meta, callbacks);
  } else {
    handleToolResultEntry(ctx, obj, meta, callbacks);
  }
}

export function computeConversationStatus(ctx, latestMtimeMs, stoppedSessions) {
  const stoppedInfo = stoppedSessions.get(ctx.convId);
  if (stoppedInfo !== undefined && ctx.lastStepMeta?.role === 'user') {
    const stepTs = Date.parse(ctx.lastStepMeta.createdAt || '') || latestMtimeMs;
    const isNewerUserStep =
      stoppedInfo.stepCount >= 0
        ? ctx.stepCount > stoppedInfo.stepCount
        : stepTs > stoppedInfo.stoppedAtMs;
    if (isNewerUserStep) {
      stoppedSessions.delete(ctx.convId);
    }
  }

  const hasPendingQuestion = ctx.pendingQuestionStep !== null;
  let status = 'idle';
  if (ctx.lastStepMeta) {
    if (ctx.lastStepMeta.status === 'ERROR') {
      status = 'error';
    } else if (!stoppedSessions.has(ctx.convId) && !hasPendingQuestion) {
      const ageMs = Date.now() - latestMtimeMs;
      const endedWithFinalReply =
        ctx.lastStepMeta.role === 'assistant' && !ctx.lastStepMeta.hasToolCalls;
      if (!endedWithFinalReply && !ctx.lastStepMeta.isOrphanBgTaskNotice && ageMs < 90_000) {
        status = 'working';
      }
    }
  }
  return { status, hasPendingQuestion };
}

/**
 * Formats a compact Markdown handoff brief from a `getSessionDetail` object,
 * including metadata, artifacts list, and the last `maxSteps` visible user/assistant steps.
 */
export function formatHandoffBriefFromDetail(
  detail,
  { maxSteps = 12, maxChars = 12_000, sourceHostName = '' } = {},
) {
  if (!detail || typeof detail !== 'object') return '';
  const summary = detail.summary && typeof detail.summary === 'object' ? detail.summary : {};
  const title = String(summary.title || summary.id || 'Untitled session').trim();
  const workspaceHint = String(summary.workspaceHint || summary.workspaceName || '').trim();
  const model = String(summary.model || '').trim();
  const hostLabel = String(
    sourceHostName || (summary.isRemotePeer ? summary.hostName : '') || 'local',
  ).trim();
  const artifacts = (Array.isArray(detail.artifacts) ? detail.artifacts : [])
    .map((a) => (typeof a === 'string' ? a : a?.fileName || ''))
    .filter(Boolean);

  const safeMaxSteps = Math.max(1, Math.min(50, Math.floor(Number(maxSteps) || 12)));
  const safeMaxChars = Math.max(500, Math.floor(Number(maxChars) || 12_000));
  const perStepLimit = Math.min(2000, Math.max(400, Math.floor(safeMaxChars / 4)));

  const headerLines = [
    '## Session Handoff Context',
    `- **Source Host:** ${hostLabel}`,
    `- **Title:** ${title}`,
  ];
  if (workspaceHint) headerLines.push(`- **Workspace:** ${workspaceHint}`);
  if (model) headerLines.push(`- **Model:** ${model}`);
  if (artifacts.length > 0) headerLines.push(`- **Artifacts:** ${artifacts.join(', ')}`);

  const visible = (Array.isArray(detail.steps) ? detail.steps : [])
    .filter((s) => s && (s.role === 'user' || s.role === 'assistant'))
    .slice(-safeMaxSteps);

  const blocks = visible.map((step) => {
    const roleLabel = step.role === 'user' ? 'User' : 'Assistant';
    let text = String(step.content || '').trim();
    if (!text && step.role === 'assistant' && Array.isArray(step.toolCalls) && step.toolCalls.length > 0) {
      text = step.toolCalls
        .slice(0, 4)
        .map((tc) => `- ${tc?.summary || tc?.name || 'tool'}`)
        .join('\n');
    }
    if (text.length > perStepLimit) {
      text = `${text.slice(0, perStepLimit).trimEnd()}\n… [truncated]`;
    }
    return `### ${roleLabel}\n${text || '(empty)'}`;
  });

  const header = headerLines.join('\n');
  if (blocks.length === 0) {
    return header.slice(0, safeMaxChars);
  }

  const transcriptHeading = '\n\n### Recent Transcript\n\n';
  const budget = safeMaxChars - header.length - transcriptHeading.length;
  if (budget <= 64) {
    return header.slice(0, safeMaxChars);
  }

  // Keep the most recent blocks that fit within `budget`
  const kept = [];
  let used = 0;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const blk = blocks[i];
    const extra = blk.length + (kept.length > 0 ? 2 : 0);
    if (used + extra > budget) {
      if (kept.length === 0) {
        kept.unshift(`${blk.slice(0, Math.max(0, budget - 16)).trimEnd()}\n… [truncated]`);
      }
      break;
    }
    kept.unshift(blk);
    used += extra;
  }

  const out = `${header}${transcriptHeading}${kept.join('\n\n')}`;
  return out.length > safeMaxChars ? out.slice(0, safeMaxChars) : out;
}
