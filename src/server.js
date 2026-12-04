import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getEnvConfig,
  loadDotEnv,
  maskApiKey,
  mergeConfig,
  normalizeScheduleTimes,
} from './config.js';
import { parseQuotaResponse, resetEndpointCache } from './minimax.js';
import { AutoWakeScheduler } from './scheduler.js';
import { Store } from './store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const PUBLIC_HTML_PATH = path.join(PROJECT_ROOT, 'public', 'index.html');

loadDotEnv(path.join(PROJECT_ROOT, '.env'));

const envCfg = getEnvConfig();
const store = new Store(envCfg.dataDir);
store.load();

function getConfig() {
  return mergeConfig(envCfg, store.state.settings);
}

const scheduler = new AutoWakeScheduler(store, getConfig);

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res, html) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

function checkBasicAuth(req, password) {
  if (!password) return true;
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Basic ')) return false;
  let decoded = '';
  try {
    decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const colonIdx = decoded.indexOf(':');
  const pass = colonIdx >= 0 ? decoded.slice(colonIdx + 1) : decoded;
  const expectedBuf = Buffer.from(password, 'utf8');
  const actualBuf = Buffer.from(pass, 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

async function readJsonBody(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > 256 * 1024) {
      const err = new Error('请求体过大');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    const err = new Error('无效的 JSON 请求体');
    err.statusCode = 400;
    throw err;
  }
}

function getRecomputedQuota(cfg) {
  const saved = store.state.lastQuota;
  if (!saved) return null;
  if (saved.raw) {
    return {
      ...saved,
      models: parseQuotaResponse(saved.raw, cfg.usageCountMode),
    };
  }
  return saved;
}

function computeSummary(history) {
  const list = Array.isArray(history) ? history : [];
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const startMs = startOfDay.getTime();

  let successCount = 0;
  let failCount = 0;
  let todayCount = 0;

  for (const item of list) {
    if (item?.success) successCount += 1;
    else failCount += 1;
    if (Number(item?.timestamp) >= startMs) {
      todayCount += 1;
    }
  }

  return {
    totalTriggers: list.length,
    successCount,
    failCount,
    todayCount,
    lastLatencyMs: list[0]?.latencyMs ?? null,
  };
}

function buildSanitizedConfig(cfg) {
  return {
    hasApiKey: Boolean(cfg.apiKey),
    apiKeyMasked: maskApiKey(cfg.apiKey),
    apiKeySource: cfg.apiKeySource,
    hasEnvApiKey: Boolean(envCfg.apiKey),
    region: cfg.region,
    protocol: cfg.protocol,
    model: cfg.model,
    apiHost: cfg.apiHost,
    quotaUrl: cfg.quotaUrl,
    wakeMode: cfg.wakeMode,
    autoEnabled: cfg.autoEnabled,
    pollIntervalSeconds: cfg.pollIntervalSeconds,
    windowBufferSeconds: cfg.windowBufferSeconds,
    fallbackIntervalMinutes: cfg.fallbackIntervalMinutes,
    scheduleTimes: cfg.scheduleTimes,
    activeHours: cfg.activeHours,
    wakePrompt: cfg.wakePrompt,
    wakeMaxTokens: cfg.wakeMaxTokens,
    usageCountMode: cfg.usageCountMode,
  };
}

function buildStatusPayload() {
  const cfg = getConfig();
  return {
    serverTime: Date.now(),
    config: buildSanitizedConfig(cfg),
    scheduler: scheduler.getStatus(),
    quota: getRecomputedQuota(cfg),
    lastQuotaError: store.state.lastQuotaError,
    summary: computeSummary(store.state.history),
    history: store.state.history,
  };
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = urlObj.pathname;
  const method = (req.method || 'GET').toUpperCase();

  try {
    if (method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        uptimeSec: Math.floor(process.uptime()),
      });
    }

    if (!checkBasicAuth(req, envCfg.dashboardPassword)) {
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="MiniMax Auto Wake"',
        'Content-Type': 'application/json; charset=utf-8',
      });
      return res.end(JSON.stringify({ ok: false, error: '需要密码认证' }));
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(PUBLIC_HTML_PATH, 'utf8');
      return sendHtml(res, html);
    }

    if (method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, buildStatusPayload());
    }

    if (method === 'POST' && pathname === '/api/wake') {
      const record = await scheduler.triggerWake('manual');
      return sendJson(res, 200, {
        ok: record.success,
        record,
        status: scheduler.getStatus(),
        payload: buildStatusPayload(),
      });
    }

    if (method === 'POST' && pathname === '/api/quota/refresh') {
      await scheduler.refreshQuota({ rescheduleAfter: true });
      const cfg = getConfig();
      return sendJson(res, 200, {
        ok: !store.state.lastQuotaError,
        quota: getRecomputedQuota(cfg),
        error: store.state.lastQuotaError,
        status: scheduler.getStatus(),
        payload: buildStatusPayload(),
      });
    }

    if (method === 'POST' && pathname === '/api/scheduler/toggle') {
      const body = await readJsonBody(req);
      const current = getConfig();
      const nextEnabled =
        typeof body.enabled === 'boolean' ? body.enabled : !current.autoEnabled;
      store.updateSettings({ autoEnabled: nextEnabled });
      scheduler.reschedule();
      return sendJson(res, 200, {
        ok: true,
        enabled: nextEnabled,
        payload: buildStatusPayload(),
      });
    }

    if (method === 'PUT' && pathname === '/api/settings') {
      const body = await readJsonBody(req);
      const patch = {};

      if (body.clearApiKey === true) {
        patch.apiKey = null;
      } else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
        patch.apiKey = body.apiKey.trim();
      }

      if (body.region !== undefined) patch.region = String(body.region);
      if (body.protocol !== undefined) patch.protocol = String(body.protocol);
      if (body.model !== undefined) {
        const trimmedModel = String(body.model).trim();
        if (trimmedModel) patch.model = trimmedModel;
      }
      if (body.apiHost !== undefined) {
        patch.apiHost = String(body.apiHost).trim().replace(/\/+$/, '');
      }
      if (body.quotaUrl !== undefined) {
        patch.quotaUrl = String(body.quotaUrl).trim();
      }
      if (body.wakeMode !== undefined) patch.wakeMode = String(body.wakeMode);
      if (typeof body.autoEnabled === 'boolean') patch.autoEnabled = body.autoEnabled;
      if (body.pollIntervalSeconds !== undefined) {
        patch.pollIntervalSeconds = Number(body.pollIntervalSeconds);
      }
      if (body.windowBufferSeconds !== undefined) {
        patch.windowBufferSeconds = Number(body.windowBufferSeconds);
      }
      if (body.fallbackIntervalMinutes !== undefined) {
        patch.fallbackIntervalMinutes = Number(body.fallbackIntervalMinutes);
      }
      if (body.scheduleTimes !== undefined) {
        patch.scheduleTimes = normalizeScheduleTimes(body.scheduleTimes);
      }
      if (body.activeHours !== undefined) {
        patch.activeHours = String(body.activeHours).trim();
      }
      if (body.wakePrompt !== undefined) {
        const trimmedPrompt = String(body.wakePrompt).trim();
        if (trimmedPrompt) patch.wakePrompt = trimmedPrompt;
      }
      if (body.wakeMaxTokens !== undefined) {
        patch.wakeMaxTokens = Number(body.wakeMaxTokens);
      }
      if (body.usageCountMode !== undefined) {
        patch.usageCountMode = String(body.usageCountMode);
      }

      store.updateSettings(patch);
      resetEndpointCache();
      scheduler.schedulePolling();
      scheduler.reschedule();

      if (body.refreshQuota !== false && getConfig().apiKey) {
        await scheduler.refreshQuota({ rescheduleAfter: true });
      }

      return sendJson(res, 200, {
        ok: true,
        payload: buildStatusPayload(),
      });
    }

    if (method === 'DELETE' && pathname === '/api/history') {
      store.clearHistory();
      return sendJson(res, 200, {
        ok: true,
        payload: buildStatusPayload(),
      });
    }

    return sendJson(res, 404, { ok: false, error: 'Not Found' });
  } catch (err) {
    const statusCode = err?.statusCode || 500;
    return sendJson(res, statusCode, {
      ok: false,
      error: err?.message || 'Internal Server Error',
    });
  }
});

server.listen(envCfg.port, envCfg.host, () => {
  const cfg = getConfig();
  const displayHost = envCfg.host === '0.0.0.0' ? '127.0.0.1' : envCfg.host;
  console.log('====================================================');
  console.log(' MiniMax 5小时自动激活与用量监控服务已启动');
  console.log(` 后台地址: http://${displayHost}:${envCfg.port}`);
  console.log(` API Key : ${cfg.apiKey ? `已配置 (${maskApiKey(cfg.apiKey)}, 来源: ${cfg.apiKeySource})` : '未配置（可在 .env 或网页设置中填入）'}`);
  console.log(` 模式/模型: ${cfg.wakeMode} / ${cfg.model} (${cfg.protocol}, 区域: ${cfg.region})`);
  console.log(` 数据目录: ${store.dataDir}`);
  console.log('====================================================');

  scheduler.start().catch((err) => {
    console.error('[scheduler] startup error:', err);
  });
});

function shutdown(signal) {
  console.log(`\n收到 ${signal}，正在关闭服务...`);
  scheduler.stop();
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
