import fs from 'node:fs';
import path from 'node:path';

const MAX_HISTORY_ITEMS = 200;

function createEmptyState() {
  return {
    settings: {},
    history: [],
    lastQuota: null,
    lastQuotaError: null,
    meta: {
      lastAutoWakeAt: null,
      lastScheduledSlot: null,
    },
  };
}

/**
 * File-backed JSON state store with atomic-ish save and Windows fallback.
 */
export class Store {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir || './data');
    this.filePath = path.join(this.dataDir, 'state.json');
    this.state = createEmptyState();
  }

  load() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (!fs.existsSync(this.filePath)) {
      this.save();
      return this.state;
    }

    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.state = {
        settings: parsed?.settings && typeof parsed.settings === 'object' ? parsed.settings : {},
        history: Array.isArray(parsed?.history) ? parsed.history.slice(0, MAX_HISTORY_ITEMS) : [],
        lastQuota: parsed?.lastQuota || null,
        lastQuotaError: parsed?.lastQuotaError || null,
        meta: {
          lastAutoWakeAt: parsed?.meta?.lastAutoWakeAt || null,
          lastScheduledSlot: parsed?.meta?.lastScheduledSlot || null,
        },
      };
    } catch (err) {
      console.warn(`[store] Failed to read ${this.filePath}, starting fresh:`, err.message);
      this.state = createEmptyState();
    }
    return this.state;
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const serialized = JSON.stringify(this.state, null, 2);
    const tmpPath = `${this.filePath}.tmp`;

    try {
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY')) {
        fs.writeFileSync(this.filePath, serialized, 'utf8');
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      } else {
        throw err;
      }
    }
  }

  addHistory(entry) {
    this.state.history.unshift(entry);
    if (this.state.history.length > MAX_HISTORY_ITEMS) {
      this.state.history = this.state.history.slice(0, MAX_HISTORY_ITEMS);
    }
    this.save();
    return entry;
  }

  clearHistory() {
    this.state.history = [];
    this.save();
  }

  updateSettings(patch) {
    const next = { ...this.state.settings };
    for (const [k, v] of Object.entries(patch || {})) {
      if (v === undefined) continue;
      if (v === null) {
        delete next[k];
      } else {
        next[k] = v;
      }
    }
    this.state.settings = next;
    this.save();
    return this.state.settings;
  }

  setQuota(snapshot) {
    this.state.lastQuota = snapshot;
    this.state.lastQuotaError = null;
    this.save();
  }

  setQuotaError(errInfo) {
    this.state.lastQuotaError = errInfo;
    this.save();
  }

  setMeta(patch) {
    this.state.meta = {
      ...this.state.meta,
      ...(patch || {}),
    };
    this.save();
  }
}
