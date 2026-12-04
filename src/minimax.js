const REGION_CONFIG = {
  cn: {
    chatHost: 'https://api.minimaxi.com',
    quotaUrls: [
      'https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains',
      'https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains',
      'https://api.minimaxi.com/v1/token_plan/remains',
    ],
  },
  global: {
    chatHost: 'https://api.minimax.io',
    quotaUrls: [
      'https://www.minimax.io/v1/api/openplatform/coding_plan/remains',
      'https://api.minimax.io/v1/api/openplatform/coding_plan/remains',
      'https://api.minimax.io/v1/token_plan/remains',
      'https://www.minimax.io/v1/token_plan/remains',
    ],
  },
};

let endpointCache = {
  signature: '',
  workingRegion: null,
  workingQuotaUrl: null,
};

function getSignature(cfg) {
  return `${cfg.apiKey}|${cfg.region}|${cfg.apiHost}|${cfg.quotaUrl}`;
}

function ensureCacheValid(cfg) {
  const sig = getSignature(cfg);
  if (endpointCache.signature !== sig) {
    endpointCache = {
      signature: sig,
      workingRegion: null,
      workingQuotaUrl: null,
    };
  }
}

export function resetEndpointCache() {
  endpointCache = {
    signature: '',
    workingRegion: null,
    workingQuotaUrl: null,
  };
}

function normalizeTimestamp(ts) {
  const num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num < 1e12 ? num * 1000 : num;
}

function computeCountPair(total, rawCount, usageCountMode) {
  const safeTotal = Number.isFinite(Number(total)) ? Math.max(0, Number(total)) : 0;
  const safeRaw = Number.isFinite(Number(rawCount)) ? Math.max(0, Number(rawCount)) : 0;

  if (usageCountMode === 'used') {
    const used = safeRaw;
    const remaining = Math.max(0, safeTotal - used);
    return { total: safeTotal, used, remaining };
  }

  // Default: MiniMax current_interval_usage_count / current_weekly_usage_count represents remaining quota
  const remaining = safeRaw;
  const used = Math.max(0, safeTotal - remaining);
  return { total: safeTotal, used, remaining };
}

/**
 * Normalize MiniMax quota response into UI-friendly fields.
 */
export function parseQuotaResponse(json, usageCountMode = 'remaining') {
  const now = Date.now();
  const list = Array.isArray(json?.model_remains) ? json.model_remains : [];

  return list.map((item) => {
    const startTime = normalizeTimestamp(item?.start_time);
    const endTime = normalizeTimestamp(item?.end_time);

    let remainsTimeMs = 0;
    if (endTime > 0) {
      remainsTimeMs = Math.max(0, endTime - now);
    } else if (Number(item?.remains_time) > 0) {
      const rt = Number(item.remains_time);
      remainsTimeMs = rt > 100000 ? rt : rt * 1000;
    }

    const interval = computeCountPair(
      item?.current_interval_total_count ?? 0,
      item?.current_interval_usage_count ?? 0,
      usageCountMode,
    );

    const intervalStatus =
      item?.current_interval_status !== undefined && item?.current_interval_status !== null
        ? Number(item.current_interval_status)
        : null;
    const weeklyStatus =
      item?.current_weekly_status !== undefined && item?.current_weekly_status !== null
        ? Number(item.current_weekly_status)
        : null;

    const rawIntervalPct =
      item?.current_interval_remaining_percent !== undefined &&
      item?.current_interval_remaining_percent !== null
        ? Number(item.current_interval_remaining_percent)
        : null;
    const rawWeeklyPct =
      item?.current_weekly_remaining_percent !== undefined &&
      item?.current_weekly_remaining_percent !== null
        ? Number(item.current_weekly_remaining_percent)
        : null;

    let intervalRemainingPercent = null;
    if (rawIntervalPct !== null && Number.isFinite(rawIntervalPct)) {
      intervalRemainingPercent = Math.min(100, Math.max(0, Math.round(rawIntervalPct)));
    } else if (interval.total > 0) {
      intervalRemainingPercent = Math.min(
        100,
        Math.max(0, Math.round((interval.remaining / interval.total) * 100)),
      );
    }
    const intervalUsedPercent =
      intervalRemainingPercent !== null ? Math.max(0, 100 - intervalRemainingPercent) : null;
    const quotaDisplayType =
      interval.total > 0 ? 'count' : intervalRemainingPercent !== null ? 'percent' : 'unknown';

    const weeklyTotalNum =
      item?.current_weekly_total_count !== undefined && item?.current_weekly_total_count !== null
        ? Number(item.current_weekly_total_count)
        : 0;
    const weekly =
      weeklyTotalNum > 0
        ? computeCountPair(
            weeklyTotalNum,
            item?.current_weekly_usage_count ?? 0,
            usageCountMode,
          )
        : { total: 0, used: 0, remaining: 0 };

    let weeklyRemainingPercent = null;
    if (rawWeeklyPct !== null && Number.isFinite(rawWeeklyPct)) {
      weeklyRemainingPercent = Math.min(100, Math.max(0, Math.round(rawWeeklyPct)));
    } else if (weekly.total > 0) {
      weeklyRemainingPercent = Math.min(
        100,
        Math.max(0, Math.round((weekly.remaining / weekly.total) * 100)),
      );
    }
    const weeklyUsedPercent =
      weeklyRemainingPercent !== null ? Math.max(0, 100 - weeklyRemainingPercent) : null;
    const weeklyUnlimited = weeklyStatus === 3 && weekly.total === 0;
    const hasWeekly = weekly.total > 0 || weeklyRemainingPercent !== null;
    const weeklyDisplayType =
      weekly.total > 0
        ? 'count'
        : weeklyUnlimited
          ? 'unlimited'
          : weeklyRemainingPercent !== null
            ? 'percent'
            : 'none';

    const weeklyStartTime = normalizeTimestamp(item?.weekly_start_time);
    const weeklyEndTime = normalizeTimestamp(item?.weekly_end_time);
    const weeklyRemainsTimeMs = weeklyEndTime > 0 ? Math.max(0, weeklyEndTime - now) : 0;

    return {
      modelName: String(item?.model_name || 'MiniMax-M*'),
      startTime,
      endTime,
      remainsTimeMs,
      isWindowActive: endTime > now,
      intervalTotal: interval.total,
      intervalRemaining: interval.remaining,
      intervalUsed: interval.used,
      intervalStatus,
      intervalRemainingPercent,
      intervalUsedPercent,
      quotaDisplayType,
      hasWeekly,
      weeklyTotal: weekly.total,
      weeklyRemaining: weekly.remaining,
      weeklyUsed: weekly.used,
      weeklyStatus,
      weeklyRemainingPercent,
      weeklyUsedPercent,
      weeklyUnlimited,
      weeklyDisplayType,
      weeklyStartTime,
      weeklyEndTime,
      weeklyRemainsTimeMs,
    };
  });
}

function buildQuotaCandidates(cfg) {
  ensureCacheValid(cfg);
  if (cfg.quotaUrl) {
    return [{ region: cfg.region === 'auto' ? 'custom' : cfg.region, url: cfg.quotaUrl }];
  }

  const candidates = [];
  const pushRegion = (regionKey) => {
    for (const url of REGION_CONFIG[regionKey].quotaUrls) {
      candidates.push({ region: regionKey, url });
    }
  };

  if (cfg.region === 'cn') {
    pushRegion('cn');
  } else if (cfg.region === 'global') {
    pushRegion('global');
  } else {
    if (endpointCache.workingRegion === 'global') {
      pushRegion('global');
      pushRegion('cn');
    } else {
      pushRegion('cn');
      pushRegion('global');
    }
  }

  if (endpointCache.workingQuotaUrl) {
    const idx = candidates.findIndex((c) => c.url === endpointCache.workingQuotaUrl);
    if (idx > 0) {
      const [cached] = candidates.splice(idx, 1);
      candidates.unshift(cached);
    }
  }

  return candidates;
}

function inferRegionFromHost(host, fallback) {
  if (/minimaxi\.com/i.test(host)) return 'cn';
  if (/minimax\.io/i.test(host)) return 'global';
  return fallback;
}

function buildChatCandidates(cfg) {
  ensureCacheValid(cfg);
  if (cfg.apiHost) {
    return [
      {
        region: inferRegionFromHost(cfg.apiHost, cfg.region === 'auto' ? 'custom' : cfg.region),
        host: cfg.apiHost.replace(/\/+$/, ''),
      },
    ];
  }

  if (cfg.region === 'cn') {
    return [{ region: 'cn', host: REGION_CONFIG.cn.chatHost }];
  }
  if (cfg.region === 'global') {
    return [{ region: 'global', host: REGION_CONFIG.global.chatHost }];
  }

  if (endpointCache.workingRegion === 'global') {
    return [
      { region: 'global', host: REGION_CONFIG.global.chatHost },
      { region: 'cn', host: REGION_CONFIG.cn.chatHost },
    ];
  }
  return [
    { region: 'cn', host: REGION_CONFIG.cn.chatHost },
    { region: 'global', host: REGION_CONFIG.global.chatHost },
  ];
}

function extractApiError(json, httpStatus) {
  const baseCode = json?.base_resp?.status_code;
  const baseMsg = json?.base_resp?.status_msg;
  if (baseCode !== undefined && baseCode !== 0) {
    return `status_code=${baseCode}${baseMsg ? `: ${baseMsg}` : ''}`;
  }
  if (json?.error?.message) {
    return `HTTP ${httpStatus}: ${json.error.message}`;
  }
  if (json?.message && httpStatus >= 400) {
    return `HTTP ${httpStatus}: ${json.message}`;
  }
  return `HTTP ${httpStatus}`;
}

/**
 * Fetch remaining quota from MiniMax coding/token plan endpoints.
 */
export async function fetchQuota(cfg) {
  if (!cfg.apiKey) {
    const err = new Error('未配置 MINIMAX_API_KEY');
    err.attempts = [];
    throw err;
  }

  const candidates = buildQuotaCandidates(cfg);
  const attempts = [];

  for (const candidate of candidates) {
    try {
      const res = await fetch(candidate.url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(15000),
      });

      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }

      if (!res.ok) {
        const msg = extractApiError(json, res.status);
        attempts.push({ url: candidate.url, status: res.status, message: msg });
        continue;
      }

      if (!json || typeof json !== 'object') {
        attempts.push({ url: candidate.url, status: res.status, message: '响应不是合法 JSON' });
        continue;
      }

      if (json.base_resp && json.base_resp.status_code !== 0) {
        attempts.push({
          url: candidate.url,
          status: res.status,
          message: extractApiError(json, res.status),
        });
        continue;
      }

      if (!Array.isArray(json.model_remains)) {
        attempts.push({
          url: candidate.url,
          status: res.status,
          message: '响应缺少 model_remains 数组',
        });
        continue;
      }

      if (candidate.region === 'cn' || candidate.region === 'global') {
        endpointCache.workingRegion = candidate.region;
      }
      endpointCache.workingQuotaUrl = candidate.url;

      const models = parseQuotaResponse(json, cfg.usageCountMode);
      return {
        fetchedAt: Date.now(),
        region: candidate.region,
        endpoint: candidate.url,
        models,
        raw: json,
      };
    } catch (err) {
      attempts.push({
        url: candidate.url,
        status: 0,
        message: err?.name === 'TimeoutError' ? '请求超时 (15s)' : err?.message || String(err),
      });
    }
  }

  const summary = attempts.map((a) => `${a.url} -> ${a.message}`).join(' | ');
  const error = new Error(`查询剩余用量失败: ${summary}`);
  error.attempts = attempts;
  throw error;
}

function extractReplyAndUsage(json, protocol) {
  if (protocol === 'anthropic') {
    const contentBlocks = Array.isArray(json?.content) ? json.content : [];
    const textPart = contentBlocks.find((b) => b?.type === 'text' && typeof b?.text === 'string');
    const rawText = textPart ? textPart.text : '';
    const promptTokens = Number(json?.usage?.input_tokens ?? 0) || 0;
    const completionTokens = Number(json?.usage?.output_tokens ?? 0) || 0;
    return {
      replyPreview: rawText.trim().slice(0, 100),
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
    };
  }

  const choice = Array.isArray(json?.choices) ? json.choices[0] : null;
  const rawText =
    typeof choice?.message?.content === 'string'
      ? choice.message.content
      : typeof choice?.text === 'string'
        ? choice.text
        : '';
  const promptTokens = Number(json?.usage?.prompt_tokens ?? 0) || 0;
  const completionTokens = Number(json?.usage?.completion_tokens ?? 0) || 0;
  const totalTokens = Number(json?.usage?.total_tokens ?? promptTokens + completionTokens) || 0;

  return {
    replyPreview: rawText.trim().slice(0, 100),
    usage: {
      promptTokens,
      completionTokens,
      totalTokens,
    },
  };
}

/**
 * Send a minimal completion request to activate/refresh the 5-hour rolling window.
 */
export async function sendWakeMessage(cfg) {
  if (!cfg.apiKey) {
    throw new Error('未配置 MINIMAX_API_KEY');
  }

  const candidates = buildChatCandidates(cfg);
  const attempts = [];
  const protocol = cfg.protocol === 'anthropic' ? 'anthropic' : 'openai';

  for (const candidate of candidates) {
    const endpoint =
      protocol === 'anthropic'
        ? `${candidate.host}/anthropic/v1/messages`
        : `${candidate.host}/v1/chat/completions`;

    const headers =
      protocol === 'anthropic'
        ? {
            'x-api-key': cfg.apiKey,
            'anthropic-version': '2023-06-01',
            'Content-Type': 'application/json',
          }
        : {
            Authorization: `Bearer ${cfg.apiKey}`,
            'Content-Type': 'application/json',
          };

    const body =
      protocol === 'anthropic'
        ? {
            model: cfg.model,
            max_tokens: Math.max(1, cfg.wakeMaxTokens),
            messages: [{ role: 'user', content: cfg.wakePrompt }],
          }
        : {
            model: cfg.model,
            messages: [{ role: 'user', content: cfg.wakePrompt }],
            max_tokens: Math.max(1, cfg.wakeMaxTokens),
            stream: false,
          };

    const startedAt = Date.now();
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      const latencyMs = Date.now() - startedAt;

      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }

      if (!res.ok) {
        const msg = extractApiError(json, res.status);
        attempts.push({ endpoint, status: res.status, message: msg });
        continue;
      }

      if (!json || typeof json !== 'object') {
        attempts.push({ endpoint, status: res.status, message: '响应不是合法 JSON' });
        continue;
      }

      if (json.base_resp && json.base_resp.status_code !== 0) {
        attempts.push({
          endpoint,
          status: res.status,
          message: extractApiError(json, res.status),
        });
        continue;
      }

      if (candidate.region === 'cn' || candidate.region === 'global') {
        endpointCache.workingRegion = candidate.region;
      }

      const parsed = extractReplyAndUsage(json, protocol);
      return {
        latencyMs,
        usage: parsed.usage,
        replyPreview: parsed.replyPreview,
        region: candidate.region,
        endpoint,
        model: cfg.model,
        protocol,
      };
    } catch (err) {
      attempts.push({
        endpoint,
        status: 0,
        message: err?.name === 'TimeoutError' ? '请求超时 (30s)' : err?.message || String(err),
      });
    }
  }

  const summary = attempts.map((a) => `${a.endpoint} -> ${a.message}`).join(' | ');
  const error = new Error(`激活请求失败: ${summary}`);
  error.attempts = attempts;
  throw error;
}
