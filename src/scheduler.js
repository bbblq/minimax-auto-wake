import crypto from 'node:crypto';
import { fetchQuota, parseQuotaResponse, sendWakeMessage } from './minimax.js';

const BACKOFF_MS = [60_000, 300_000, 900_000, 1_800_000];
const MIN_AUTO_COOLDOWN_MS = 60_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseActiveHours(str) {
  if (!str || typeof str !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(str.trim());
  if (!m) return null;
  const sh = Number.parseInt(m[1], 10);
  const sm = Number.parseInt(m[2], 10);
  const eh = Number.parseInt(m[3], 10);
  const em = Number.parseInt(m[4], 10);
  if (sh > 23 || sm > 59 || eh > 23 || em > 59) return null;
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (startMin === endMin) return null;
  return { startMin, endMin };
}

function isInActiveHours(timestampMs, range) {
  if (!range) return true;
  const d = new Date(timestampMs);
  const mins = d.getHours() * 60 + d.getMinutes();
  if (range.startMin < range.endMin) {
    return mins >= range.startMin && mins < range.endMin;
  }
  // Overnight wrap, e.g. 22:00 - 06:00
  return mins >= range.startMin || mins < range.endMin;
}

function getNextActiveStart(timestampMs, range) {
  if (!range || isInActiveHours(timestampMs, range)) return timestampMs;
  const base = new Date(timestampMs);
  const startHour = Math.floor(range.startMin / 60);
  const startMinute = range.startMin % 60;

  const candidate = new Date(base);
  candidate.setHours(startHour, startMinute, 0, 0);
  if (candidate.getTime() <= timestampMs) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.getTime();
}

function formatDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function findNextScheduleSlot(nowMs, scheduleTimes, lastScheduledSlot) {
  if (!Array.isArray(scheduleTimes) || scheduleTimes.length === 0) {
    return null;
  }
  const nowDate = new Date(nowMs);
  for (let dayOffset = 0; dayOffset <= 2; dayOffset += 1) {
    const day = new Date(nowDate);
    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() + dayOffset);
    const dateKey = formatDateKey(day);

    for (const timeStr of scheduleTimes) {
      const [hStr, mStr] = timeStr.split(':');
      const target = new Date(day);
      target.setHours(Number.parseInt(hStr, 10), Number.parseInt(mStr, 10), 0, 0);
      const slotKey = `${dateKey} ${timeStr}`;

      if (slotKey === lastScheduledSlot) {
        continue;
      }
      if (target.getTime() >= nowMs - 1000) {
        return {
          targetAt: Math.max(nowMs + 500, target.getTime()),
          slotTime: timeStr,
          slotKey,
        };
      }
    }
  }
  return null;
}

export function pickPrimaryModel(quotaSnapshot, preferredModel) {
  if (!quotaSnapshot) return null;
  const models = Array.isArray(quotaSnapshot.models) ? quotaSnapshot.models : [];
  if (models.length === 0) return null;
  const target = String(preferredModel || '').trim().toLowerCase();

  if (target) {
    const exact = models.find((m) => String(m.modelName || '').toLowerCase() === target);
    if (exact) return exact;

    const wildcard = models.find((m) => {
      const name = String(m.modelName || '').toLowerCase();
      if (!name) return false;
      if (name.endsWith('*')) {
        return target.startsWith(name.slice(0, -1));
      }
      return target.startsWith(name) || name.startsWith(target);
    });
    if (wildcard) return wildcard;
  }

  const generalBucket = models.find((m) =>
    ['general', 'text', 'coding'].includes(String(m.modelName || '').toLowerCase()),
  );
  if (generalBucket) return generalBucket;

  return models[0];
}

function summarizeQuotaModel(model) {
  if (!model) return null;
  return {
    modelName: model.modelName,
    quotaDisplayType: model.quotaDisplayType || 'count',
    intervalTotal: model.intervalTotal,
    intervalRemaining: model.intervalRemaining,
    intervalUsed: model.intervalUsed,
    intervalRemainingPercent: model.intervalRemainingPercent ?? null,
    intervalUsedPercent: model.intervalUsedPercent ?? null,
    startTime: model.startTime,
    endTime: model.endTime,
  };
}

export class AutoWakeScheduler {
  constructor(store, getConfig) {
    this.store = store;
    this.getConfig = getConfig;
    this.pollTimer = null;
    this.wakeTimer = null;
    this.wakeInFlight = false;
    this.quotaInFlight = false;
    this._quotaPromise = null;
    this.consecutiveFailures = 0;
    this.nextWakeAt = null;
    this.nextWakeReason = '初始化中';
    this.pendingTriggerType = 'auto_window';
    this.pendingSlotKey = null;
    this.stopped = false;
  }

  async start() {
    this.stopped = false;
    this.schedulePolling();
    const cfg = this.getConfig();
    if (cfg.apiKey) {
      await this.refreshQuota({ rescheduleAfter: false });
    }
    this.reschedule();
  }

  stop() {
    this.stopped = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
  }

  schedulePolling() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.stopped) return;

    const cfg = this.getConfig();
    const delayMs = Math.max(10_000, (cfg.pollIntervalSeconds || 60) * 1000);
    this.pollTimer = setTimeout(async () => {
      if (this.stopped) return;
      const latestCfg = this.getConfig();
      if (latestCfg.apiKey) {
        await this.refreshQuota({ rescheduleAfter: true });
      } else {
        this.reschedule();
      }
      this.schedulePolling();
    }, delayMs);
  }

  async refreshQuota({ rescheduleAfter = true } = {}) {
    if (this._quotaPromise) {
      return this._quotaPromise;
    }

    const cfg = this.getConfig();
    if (!cfg.apiKey) {
      this.store.setQuotaError({
        at: Date.now(),
        message: '未配置 MINIMAX_API_KEY',
        attempts: [],
      });
      if (rescheduleAfter) this.reschedule();
      return null;
    }

    this.quotaInFlight = true;
    this._quotaPromise = (async () => {
      try {
        const snapshot = await fetchQuota(cfg);
        this.store.setQuota(snapshot);
        return snapshot;
      } catch (err) {
        this.store.setQuotaError({
          at: Date.now(),
          message: err?.message || String(err),
          attempts: Array.isArray(err?.attempts) ? err.attempts : [],
        });
        return null;
      } finally {
        this.quotaInFlight = false;
        this._quotaPromise = null;
        if (rescheduleAfter && !this.stopped) {
          this.reschedule();
        }
      }
    })();

    return this._quotaPromise;
  }

  async triggerWake(triggerType = 'manual', metaInfo = {}) {
    if (this.wakeInFlight) {
      const err = new Error('当前已有激活请求正在执行，请稍后再试');
      err.statusCode = 409;
      throw err;
    }

    const cfg = this.getConfig();
    if (!cfg.apiKey) {
      const err = new Error('未配置 MINIMAX_API_KEY，请先在设置中或 .env 文件内填写');
      err.statusCode = 400;
      throw err;
    }

    this.wakeInFlight = true;
    const now = Date.now();
    const beforeSnapshot = this.store.state.lastQuota
      ? {
          ...this.store.state.lastQuota,
          models: parseQuotaResponse(this.store.state.lastQuota.raw, cfg.usageCountMode),
        }
      : null;
    const quotaBefore = summarizeQuotaModel(pickPrimaryModel(beforeSnapshot, cfg.model));

    let record;
    try {
      const res = await sendWakeMessage(cfg);
      this.consecutiveFailures = 0;

      if (triggerType !== 'manual') {
        this.store.setMeta({
          lastAutoWakeAt: Date.now(),
          lastScheduledSlot: metaInfo.slotKey || this.store.state.meta.lastScheduledSlot,
        });
      }

      // Wait briefly so MiniMax registers the new 5-hour rolling window, then refresh quota
      await sleep(2000);
      const afterSnapshot = await this.refreshQuota({ rescheduleAfter: false });
      const quotaAfter = summarizeQuotaModel(pickPrimaryModel(afterSnapshot, cfg.model));

      record = {
        id: crypto.randomUUID(),
        timestamp: now,
        triggerType,
        success: true,
        model: res.model,
        protocol: res.protocol,
        region: res.region,
        endpoint: res.endpoint,
        latencyMs: res.latencyMs,
        usage: res.usage,
        replyPreview: res.replyPreview,
        error: null,
        quotaBefore,
        quotaAfter,
      };
      this.store.addHistory(record);
      return record;
    } catch (err) {
      if (triggerType !== 'manual') {
        this.consecutiveFailures += 1;
        this.store.setMeta({
          lastAutoWakeAt: Date.now(),
          lastScheduledSlot: metaInfo.slotKey || this.store.state.meta.lastScheduledSlot,
        });
      }

      record = {
        id: crypto.randomUUID(),
        timestamp: now,
        triggerType,
        success: false,
        model: cfg.model,
        protocol: cfg.protocol,
        region: cfg.region,
        endpoint: cfg.apiHost || '',
        latencyMs: 0,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        replyPreview: '',
        error: err?.message || String(err),
        quotaBefore,
        quotaAfter: null,
      };
      this.store.addHistory(record);
      return record;
    } finally {
      this.wakeInFlight = false;
      if (!this.stopped) {
        this.reschedule();
      }
    }
  }

  computeNextPlan(cfg, now = Date.now()) {
    if (!cfg.apiKey) {
      return { nextWakeAt: null, reason: '未配置 API Key', triggerType: 'auto_window', slotKey: null };
    }
    if (!cfg.autoEnabled) {
      return { nextWakeAt: null, reason: '自动触发已暂停', triggerType: 'auto_window', slotKey: null };
    }

    const activeRange = parseActiveHours(cfg.activeHours);
    if (activeRange && !isInActiveHours(now, activeRange)) {
      const nextActive = getNextActiveStart(now, activeRange);
      return {
        nextWakeAt: nextActive,
        reason: `当前不在活跃时段 (${cfg.activeHours})，等待进入活跃时段`,
        triggerType: cfg.wakeMode === 'interval' ? 'auto_interval' : 'auto_window',
        slotKey: null,
      };
    }

    const backoffIdx = Math.min(BACKOFF_MS.length - 1, Math.max(0, this.consecutiveFailures - 1));
    const backoffMs = this.consecutiveFailures > 0 ? BACKOFF_MS[backoffIdx] : 0;
    const lastAutoWakeAt = this.store.state.meta?.lastAutoWakeAt || 0;
    const latestHistoryTs = this.store.state.history?.[0]?.timestamp || 0;
    const lastAnyWakeAt = Math.max(lastAutoWakeAt, latestHistoryTs);

    let plan;

    if (cfg.wakeMode === 'schedule') {
      const slot = findNextScheduleSlot(
        now,
        cfg.scheduleTimes,
        this.store.state.meta?.lastScheduledSlot,
      );
      if (!slot) {
        return {
          nextWakeAt: null,
          reason: '未配置有效的每日定点时间',
          triggerType: 'auto_schedule',
          slotKey: null,
        };
      }
      const targetAt = backoffMs > 0 ? Math.max(slot.targetAt, now + backoffMs) : slot.targetAt;
      plan = {
        nextWakeAt: targetAt,
        reason:
          backoffMs > 0
            ? `定点激活 (${slot.slotTime})，失败退避重试中`
            : `每日定点激活 (${slot.slotTime})`,
        triggerType: 'auto_schedule',
        slotKey: slot.slotKey,
      };
    } else if (cfg.wakeMode === 'interval') {
      const intervalMs = cfg.fallbackIntervalMinutes * 60_000;
      let targetAt;
      let reason = `固定间隔定时激活 (每 ${cfg.fallbackIntervalMinutes} 分钟)`;
      if (this.consecutiveFailures > 0) {
        targetAt = now + backoffMs;
        reason = `固定间隔触发失败，第 ${this.consecutiveFailures} 次退避重试中`;
      } else if (!lastAnyWakeAt) {
        targetAt = now + 5000;
        reason = '固定间隔模式：首次激活即将执行';
      } else {
        targetAt = Math.max(now + 1000, lastAnyWakeAt + intervalMs);
      }
      plan = {
        nextWakeAt: targetAt,
        reason,
        triggerType: 'auto_interval',
        slotKey: null,
      };
    } else {
      // Smart mode: align directly to MiniMax 5-hour window endTime
      const cached = this.store.state.lastQuota;
      const quotaError = this.store.state.lastQuotaError;
      const parsedSnapshot =
        cached && cached.raw
          ? { ...cached, models: parseQuotaResponse(cached.raw, cfg.usageCountMode) }
          : cached;
      const primary = pickPrimaryModel(parsedSnapshot, cfg.model);

      if (parsedSnapshot && !quotaError && primary) {
        if (primary.endTime > now) {
          const targetAt = primary.endTime + cfg.windowBufferSeconds * 1000;
          plan = {
            nextWakeAt: targetAt,
            reason: `等待当前 5 小时周期结束自动激活 (+${cfg.windowBufferSeconds}s 缓冲)`,
            triggerType: 'auto_window',
            slotKey: null,
          };
        } else {
          const cooldownUntil = lastAutoWakeAt ? lastAutoWakeAt + MIN_AUTO_COOLDOWN_MS : 0;
          if (this.consecutiveFailures > 0) {
            plan = {
              nextWakeAt: Math.max(now + backoffMs, cooldownUntil),
              reason: `周期未激活，第 ${this.consecutiveFailures} 次失败退避重试中`,
              triggerType: 'auto_window',
              slotKey: null,
            };
          } else if (cooldownUntil > now) {
            plan = {
              nextWakeAt: cooldownUntil,
              reason: '周期已到期或未激活，冷却保护后自动激活',
              triggerType: 'auto_window',
              slotKey: null,
            };
          } else {
            plan = {
              nextWakeAt: now + 1500,
              reason: '当前周期已到期或未激活，即将自动激活',
              triggerType: 'auto_window',
              slotKey: null,
            };
          }
        }
      } else {
        // Fallback to interval when quota endpoint is unavailable
        const intervalMs = cfg.fallbackIntervalMinutes * 60_000;
        let targetAt;
        if (this.consecutiveFailures > 0) {
          targetAt = now + backoffMs;
        } else if (!lastAnyWakeAt) {
          targetAt = now + 5000;
        } else {
          targetAt = Math.max(now + 1000, lastAnyWakeAt + intervalMs);
        }
        plan = {
          nextWakeAt: targetAt,
          reason: '用量接口暂不可用，降级为固定间隔触发',
          triggerType: 'auto_interval',
          slotKey: null,
        };
      }
    }

    if (activeRange && plan.nextWakeAt && !isInActiveHours(plan.nextWakeAt, activeRange)) {
      plan.nextWakeAt = getNextActiveStart(plan.nextWakeAt, activeRange);
      plan.reason = `${plan.reason}（已顺延至活跃时段 ${cfg.activeHours}）`;
    }

    return plan;
  }

  reschedule() {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    if (this.stopped) return;

    const cfg = this.getConfig();
    const now = Date.now();
    const plan = this.computeNextPlan(cfg, now);

    this.nextWakeAt = plan.nextWakeAt;
    this.nextWakeReason = plan.reason;
    this.pendingTriggerType = plan.triggerType;
    this.pendingSlotKey = plan.slotKey;

    if (!plan.nextWakeAt) {
      return;
    }

    const rawDelay = Math.max(0, plan.nextWakeAt - now);
    const delayMs = Math.min(MAX_TIMEOUT_MS, rawDelay);

    this.wakeTimer = setTimeout(async () => {
      if (this.stopped) return;
      if (rawDelay > MAX_TIMEOUT_MS) {
        this.reschedule();
        return;
      }
      if (this.wakeInFlight) {
        this.reschedule();
        return;
      }
      await this.triggerWake(this.pendingTriggerType, { slotKey: this.pendingSlotKey });
    }, delayMs);
  }

  getStatus() {
    const cfg = this.getConfig();
    const activeRange = parseActiveHours(cfg.activeHours);
    return {
      enabled: cfg.autoEnabled,
      mode: cfg.wakeMode,
      wakeInFlight: this.wakeInFlight,
      quotaInFlight: this.quotaInFlight,
      nextWakeAt: this.nextWakeAt,
      nextWakeReason: this.nextWakeReason,
      lastAutoWakeAt: this.store.state.meta?.lastAutoWakeAt || null,
      consecutiveFailures: this.consecutiveFailures,
      inActiveHours: isInActiveHours(Date.now(), activeRange),
    };
  }
}
