/**
 * Wave 3 verification test suite:
 *   #21 Dynamic model context limit inference (`inferModelContextLimit`) &
 *       `BrainWatcher` live transcript / `setSessionModelOverride` updates.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BrainWatcher } from '../packages/bridge-core/src/brain-watcher.mjs';
import { inferModelContextLimit as inferModelContextLimitFromIndex } from '../packages/bridge-core/src/index.mjs';
import { inferModelContextLimit } from '../packages/bridge-core/src/transcript-helpers.mjs';

test('#21 inferModelContextLimit maps Claude, GPT-OSS/o-series, and Gemini/default models accurately', () => {
  assert.equal(inferModelContextLimitFromIndex, inferModelContextLimit);
  // Claude -> 200k
  assert.equal(inferModelContextLimit('claude-sonnet-4'), 200_000);
  assert.equal(inferModelContextLimit('claude-opus-4'), 200_000);
  assert.equal(inferModelContextLimit('  Claude-Sonnet-4-5  '), 200_000);

  // GPT-OSS & o1 / o3 / o4 -> 128k
  assert.equal(inferModelContextLimit('gpt-oss-120b'), 128_000);
  assert.equal(inferModelContextLimit('o3-mini'), 128_000);
  assert.equal(inferModelContextLimit('o1'), 128_000);
  assert.equal(inferModelContextLimit('o4-mini'), 128_000);
  assert.equal(inferModelContextLimit('o3_high'), 128_000);

  // Gemini / pro / flash / empty -> 1M
  assert.equal(inferModelContextLimit('gemini-4-neon-xhigh'), 1_000_000);
  assert.equal(inferModelContextLimit('pro'), 1_000_000);
  assert.equal(inferModelContextLimit('flash'), 1_000_000);
  assert.equal(inferModelContextLimit(''), 1_000_000);
  assert.equal(inferModelContextLimit(), 1_000_000);
});

test('#21 BrainWatcher computes contextLimit from PLANNER_RESPONSE model and updates immutably on setSessionModelOverride', (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-w3-ctx-'));
  const brainRoot = join(tmpRoot, 'brain');
  const convId = '33333333-3333-4333-8333-333333333333';
  const logsDir = join(brainRoot, convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });

  t.after(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const transcriptLines = [
    JSON.stringify({
      type: 'USER_INPUT',
      step_index: 0,
      status: 'DONE',
      created_at: '2026-12-22T23:00:00.000Z',
      content: 'Analyze context window limit handling',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      status: 'DONE',
      created_at: '2026-12-22T23:00:02.000Z',
      model: 'claude-sonnet-4',
      input_tokens: 120_000,
      output_tokens: 4_000,
      cache_read_input_tokens: 40_000,
      content: 'Done analyzing.',
    }),
  ];
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    `${transcriptLines.join('\n')}\n`,
    'utf-8',
  );

  const watcher = new BrainWatcher({
    brainRoots: [brainRoot],
    enableFsWatch: false,
  });
  const updates = [];
  watcher.on('sessions_updated', (list) => updates.push(list));

  watcher.scanNow(false, { full: true });
  const initialSessions = watcher.listSessions(10, { skipScan: true });
  assert.equal(initialSessions.length, 1);

  const initialSummary = watcher._cache.get(convId).summary;
  assert.equal(initialSummary.model, 'claude-sonnet-4');
  assert.equal(initialSummary.tokens.contextTokens, 160_000);
  assert.equal(initialSummary.tokens.input, 120_000);
  assert.equal(initialSummary.tokens.output, 4_000);
  assert.equal(initialSummary.tokens.cacheRead, 40_000);
  assert.equal(initialSummary.tokens.contextLimit, 200_000);
  assert.notEqual(initialSummary.tokens.contextLimit, 1_000_000);

  // Override to gpt-oss-120b: must update to 128_000 without mutating prevTokens
  const prevTokens = initialSummary.tokens;
  const okGpt = watcher.setSessionModelOverride(convId, 'gpt-oss-120b');
  assert.equal(okGpt, true);

  const gptSummary = watcher._cache.get(convId).summary;
  assert.equal(gptSummary.model, 'gpt-oss-120b');
  assert.equal(gptSummary.tokens.contextLimit, 128_000);
  assert.equal(gptSummary.tokens.contextTokens, 160_000);
  assert.equal(gptSummary.tokens.input, 120_000);
  assert.equal(gptSummary.tokens.output, 4_000);
  assert.equal(gptSummary.tokens.cacheRead, 40_000);
  assert.notEqual(gptSummary.tokens, prevTokens);
  assert.equal(prevTokens.contextLimit, 200_000);
  assert.equal(updates.length, 1);
  assert.equal(updates[0][0].tokens.contextLimit, 128_000);

  // Override back to gemini-4-neon-xhigh: must return 1_000_000 without mutating gptTokens
  const gptTokens = gptSummary.tokens;
  const okGemini = watcher.setSessionModelOverride(convId, 'gemini-4-neon-xhigh');
  assert.equal(okGemini, true);

  const geminiSummary = watcher._cache.get(convId).summary;
  assert.equal(geminiSummary.model, 'gemini-4-neon-xhigh');
  assert.equal(geminiSummary.tokens.contextLimit, 1_000_000);
  assert.notEqual(geminiSummary.tokens, gptTokens);
  assert.equal(gptTokens.contextLimit, 128_000);
  assert.equal(updates.length, 2);
  assert.equal(updates[1][0].tokens.contextLimit, 1_000_000);
  assert.equal(watcher.setSessionModelOverride('non-existent-id', 'claude-opus-4'), false);
  assert.equal(watcher.setSessionModelOverride(convId, '   '), false);
});
