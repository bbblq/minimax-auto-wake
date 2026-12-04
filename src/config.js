import fs from 'node:fs';
import path from 'node:path';

/**
 * Load key-value pairs from a .env file into process.env without overriding
 * already-defined environment variables (so Docker -e / shell env always wins).
 */
export function loadDotEnv(envPath) {
  if (!envPath || !fs.existsSync(envPath)) {
    return;
  }
  const raw = fs.readFileSync(envPath, 'utf8');
  const lines = raw.split(/\r?\n/);

  for (const originalLine of lines) {
    let line = originalLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('export ')) {
      line = line.slice(7).trim();
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    if (process.env[key] !== undefined) {
      continue;
    }

    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
      val = val.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t');
    } else {
      const hashIdx = val.indexOf(' #');
      if (hashIdx !== -1) {
        val = val.slice(0, hashIdx).trim();
      }
    }
    process.env[key] = val;
  }
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function parseIntClamped(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number.parseInt(String(value), 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function parseEnum(value, allowed, fallback) {
  if (!value) return fallback;
  const normalized = String(value).trim().toLowerCase();
  return allowed.includes(normalized) ? normalized : fallback;
}

export function normalizeScheduleTimes(raw) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  const valid = [];
  for (const item of list) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(item).trim());
    if (!match) continue;
    const h = Number.parseInt(match[1], 10);
    const m = Number.parseInt(match[2], 10);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      valid.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
    }
  }
  return [...new Set(valid)].sort();
}

export function getEnvConfig() {
  return {
    apiKey: String(process.env.MINIMAX_API_KEY || '').trim(),
    region: parseEnum(process.env.MINIMAX_REGION, ['auto', 'cn', 'global'], 'auto'),
    protocol: parseEnum(process.env.MINIMAX_PROTOCOL, ['openai', 'anthropic'], 'openai'),
    model: String(process.env.MINIMAX_MODEL || 'MiniMax-M2.7').trim() || 'MiniMax-M2.7',
    apiHost: String(process.env.MINIMAX_API_HOST || '').trim().replace(/\/+$/, ''),
    quotaUrl: String(process.env.MINIMAX_QUOTA_URL || '').trim(),
    wakeMode: parseEnum(process.env.WAKE_MODE, ['smart', 'interval', 'schedule'], 'smart'),
    autoEnabled: parseBool(process.env.AUTO_ENABLED, true),
    pollIntervalSeconds: parseIntClamped(process.env.POLL_INTERVAL_SECONDS, 60, 10, 3600),
    windowBufferSeconds: parseIntClamped(process.env.WINDOW_BUFFER_SECONDS, 15, 0, 1800),
    fallbackIntervalMinutes: parseIntClamped(process.env.FALLBACK_INTERVAL_MINUTES, 301, 1, 1440),
    scheduleTimes: normalizeScheduleTimes(process.env.SCHEDULE_TIMES || '07:00,12:05,17:10,22:15'),
    activeHours: String(process.env.ACTIVE_HOURS || '').trim(),
    wakePrompt: String(process.env.WAKE_PROMPT || 'hi').trim() || 'hi',
    wakeMaxTokens: parseIntClamped(process.env.WAKE_MAX_TOKENS, 1, 1, 64),
    usageCountMode: parseEnum(process.env.USAGE_COUNT_MODE, ['remaining', 'used'], 'remaining'),
    host: String(process.env.HOST || '127.0.0.1').trim() || '127.0.0.1',
    port: parseIntClamped(process.env.PORT, 3000, 1, 65535),
    dataDir: String(process.env.DATA_DIR || './data').trim() || './data',
    dashboardPassword: String(process.env.DASHBOARD_PASSWORD || '').trim(),
  };
}

/**
 * Merge environment defaults with saved UI overrides.
 */
export function mergeConfig(envCfg, savedSettings = {}) {
  const s = savedSettings && typeof savedSettings === 'object' ? savedSettings : {};
  const savedKey = typeof s.apiKey === 'string' ? s.apiKey.trim() : '';

  let apiKey = '';
  let apiKeySource = 'none';
  if (savedKey) {
    apiKey = savedKey;
    apiKeySource = 'settings';
  } else if (envCfg.apiKey) {
    apiKey = envCfg.apiKey;
    apiKeySource = 'env';
  }

  return {
    ...envCfg,
    apiKey,
    apiKeySource,
    region: parseEnum(s.region, ['auto', 'cn', 'global'], envCfg.region),
    protocol: parseEnum(s.protocol, ['openai', 'anthropic'], envCfg.protocol),
    model: typeof s.model === 'string' && s.model.trim() ? s.model.trim() : envCfg.model,
    apiHost: typeof s.apiHost === 'string' ? s.apiHost.trim().replace(/\/+$/, '') : envCfg.apiHost,
    quotaUrl: typeof s.quotaUrl === 'string' ? s.quotaUrl.trim() : envCfg.quotaUrl,
    wakeMode: parseEnum(s.wakeMode, ['smart', 'interval', 'schedule'], envCfg.wakeMode),
    autoEnabled: s.autoEnabled !== undefined ? parseBool(s.autoEnabled, envCfg.autoEnabled) : envCfg.autoEnabled,
    pollIntervalSeconds: parseIntClamped(s.pollIntervalSeconds, envCfg.pollIntervalSeconds, 10, 3600),
    windowBufferSeconds: parseIntClamped(s.windowBufferSeconds, envCfg.windowBufferSeconds, 0, 1800),
    fallbackIntervalMinutes: parseIntClamped(s.fallbackIntervalMinutes, envCfg.fallbackIntervalMinutes, 1, 1440),
    scheduleTimes:
      s.scheduleTimes !== undefined ? normalizeScheduleTimes(s.scheduleTimes) : envCfg.scheduleTimes,
    activeHours: typeof s.activeHours === 'string' ? s.activeHours.trim() : envCfg.activeHours,
    wakePrompt: typeof s.wakePrompt === 'string' && s.wakePrompt.trim() ? s.wakePrompt.trim() : envCfg.wakePrompt,
    wakeMaxTokens: parseIntClamped(s.wakeMaxTokens, envCfg.wakeMaxTokens, 1, 64),
    usageCountMode: parseEnum(s.usageCountMode, ['remaining', 'used'], envCfg.usageCountMode),
  };
}

/**
 * Mask an API key so the full secret is never exposed in HTTP responses or logs.
 */
export function maskApiKey(key) {
  if (!key || typeof key !== 'string') return '';
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}****${trimmed.slice(-2)}`;
  }
  const prefixLen = trimmed.startsWith('sk-cp-') ? 6 : 4;
  return `${trimmed.slice(0, prefixLen)}****${trimmed.slice(-4)}`;
}
