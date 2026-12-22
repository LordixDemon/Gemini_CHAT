/**
 * Local Recurring Task & Prompt Scheduler (`ScheduleManager`).
 * Persists schedules in `<stateDir>/schedules.json` and executes due prompts via `AgentDriver`.
 */
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

function parseCronField(field, min, max) {
  const f = String(field || '*').trim();
  if (f === '*') return () => true;
  const parts = f.split(',');
  const matchers = [];
  for (const part of parts) {
    const [rangeStr, stepStr] = part.split('/');
    const step = stepStr ? Math.max(1, Number.parseInt(stepStr, 10) || 1) : 1;
    if (rangeStr === '*') {
      matchers.push((v) => (v - min) % step === 0);
    } else if (rangeStr.includes('-')) {
      const [loS, hiS] = rangeStr.split('-');
      const lo = Math.max(min, Number.parseInt(loS, 10));
      const hi = Math.min(max, Number.parseInt(hiS, 10));
      matchers.push((v) => v >= lo && v <= hi && (v - lo) % step === 0);
    } else {
      const target = Number.parseInt(rangeStr, 10);
      if (Number.isFinite(target)) {
        matchers.push((v) => v === target);
      }
    }
  }
  return matchers.length > 0 ? (v) => matchers.some((fn) => fn(v)) : () => false;
}

export function computeNextCronRunMs(cronExpr, fromMs = Date.now()) {
  const fields = String(cronExpr || '').trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const matchMin = parseCronField(fields[0], 0, 59);
  const matchHour = parseCronField(fields[1], 0, 23);
  const matchDom = parseCronField(fields[2], 1, 31);
  const matchMon = parseCronField(fields[3], 1, 12);
  const matchDow = parseCronField(fields[4], 0, 6);

  const cursor = new Date(fromMs);
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  // Scan up to 31 days in 1-minute steps (~44,640 iterations worst case, <2ms)
  for (let i = 0; i < 60 * 24 * 31; i += 1) {
    if (
      matchMin(cursor.getMinutes()) &&
      matchHour(cursor.getHours()) &&
      matchDom(cursor.getDate()) &&
      matchMon(cursor.getMonth() + 1) &&
      matchDow(cursor.getDay())
    ) {
      return cursor.getTime();
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return null;
}

export class ScheduleManager extends EventEmitter {
  /**
   * @param {{
   *   stateDir: string,
   *   executeTask: (task: any) => Promise<{ ok?: boolean, conversationId?: string, error?: string }>
   * }} opts
   */
  constructor(opts) {
    super();
    this.filePath = join(opts.stateDir, 'schedules.json');
    this.executeTask = opts.executeTask;
    this.tasks = [];
    this._timer = null;
    this._runningIds = new Set();
    this._load();
  }

  _load() {
    if (!existsSync(this.filePath)) {
      this.tasks = [];
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8'));
      this.tasks = Array.isArray(parsed) ? parsed : [];
    } catch {
      this.tasks = [];
    }
  }

  _save() {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(this.tasks, null, 2));
  }

  _computeNextRunAt(task, fromMs = Date.now()) {
    if (!task.enabled) return 0;
    if (task.cronExpr) {
      return computeNextCronRunMs(task.cronExpr, fromMs) || 0;
    }
    const mins = Math.max(1, Number(task.intervalMinutes) || 60);
    return fromMs + mins * 60_000;
  }

  list() {
    return this.tasks.map((t) => ({ ...t }));
  }

  create({
    name = '',
    prompt = '',
    workspace = '',
    intervalMinutes = 60,
    cronExpr = '',
    model = '',
    turbo = true,
    enabled = true,
  } = {}) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) throw new Error('Schedule prompt is required');
    const cleanCron = String(cronExpr || '').trim();
    if (cleanCron && !computeNextCronRunMs(cleanCron)) {
      throw new Error('Invalid 5-field cron expression');
    }
    const mins = cleanCron ? 0 : Math.max(1, Math.min(10080, Number(intervalMinutes) || 60));
    const now = Date.now();
    const task = {
      id: `sch_${randomBytes(5).toString('hex')}`,
      name: String(name || cleanPrompt.split('\n')[0]).trim().slice(0, 80),
      prompt: cleanPrompt,
      workspace: String(workspace || '').trim(),
      intervalMinutes: mins,
      cronExpr: cleanCron,
      model: String(model || '').trim(),
      turbo: turbo !== false,
      enabled: enabled !== false,
      createdAt: now,
      lastRunAt: 0,
      lastStatus: 'never',
      lastConversationId: '',
      nextRunAt: 0,
    };
    task.nextRunAt = this._computeNextRunAt(task, now);
    this.tasks.unshift(task);
    this._save();
    this.emit('updated', this.list());
    return { ...task };
  }

  toggle(id, enabled) {
    const idx = this.tasks.findIndex((t) => t.id === id);
    if (idx === -1) return null;
    const nextEnabled = enabled === undefined ? !this.tasks[idx].enabled : Boolean(enabled);
    const updated = {
      ...this.tasks[idx],
      enabled: nextEnabled,
    };
    updated.nextRunAt = this._computeNextRunAt(updated, Date.now());
    this.tasks[idx] = updated;
    this._save();
    this.emit('updated', this.list());
    return { ...updated };
  }

  remove(id) {
    const prevLen = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.id !== id);
    if (this.tasks.length === prevLen) return false;
    this._save();
    this.emit('updated', this.list());
    return true;
  }

  async runNow(id) {
    const idx = this.tasks.findIndex((t) => t.id === id);
    if (idx === -1) throw new Error('Schedule not found');
    const task = this.tasks[idx];
    if (this._runningIds.has(id)) {
      return { ok: false, error: 'Schedule is already running', task: { ...task } };
    }
    this._runningIds.add(id);
    const startedAt = Date.now();
    try {
      const res = await this.executeTask({ ...task });
      const curIdx = this.tasks.findIndex((t) => t.id === id);
      if (curIdx !== -1) {
        const cur = this.tasks[curIdx];
        const next = {
          ...cur,
          lastRunAt: startedAt,
          lastStatus: res?.ok === false ? 'error' : 'ok',
          lastConversationId: res?.conversationId || cur.lastConversationId || '',
          nextRunAt: this._computeNextRunAt(cur, startedAt),
        };
        this.tasks[curIdx] = next;
        this._save();
        this.emit('updated', this.list());
      }
      return { ok: true, result: res, task: this.tasks.find((t) => t.id === id) || task };
    } catch (err) {
      const curIdx = this.tasks.findIndex((t) => t.id === id);
      if (curIdx !== -1) {
        const cur = this.tasks[curIdx];
        this.tasks[curIdx] = {
          ...cur,
          lastRunAt: startedAt,
          lastStatus: `error: ${err?.message || 'failed'}`.slice(0, 120),
          nextRunAt: this._computeNextRunAt(cur, startedAt),
        };
        this._save();
        this.emit('updated', this.list());
      }
      return { ok: false, error: err?.message || String(err) };
    } finally {
      this._runningIds.delete(id);
    }
  }

  tickDue() {
    const now = Date.now();
    for (const task of [...this.tasks]) {
      if (!task.enabled || !task.nextRunAt || task.nextRunAt > now || this._runningIds.has(task.id)) {
        continue;
      }
      void this.runNow(task.id).catch(() => {});
    }
  }

  start(pollMs = 20_000) {
    if (this._timer) return;
    this._timer = setInterval(() => this.tickDue(), pollMs);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}
