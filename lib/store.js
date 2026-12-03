import fs from 'node:fs';
import path from 'node:path';

const monthKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const dayKey = (d = new Date()) => `${monthKey(d)}-${String(d.getDate()).padStart(2, '0')}`;

const emptyBucket = () => ({
  requests: 0,
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  costUsd: 0,
  lastUsed: null,
});

function bump(bucket, { promptTokens = 0, completionTokens = 0, costUsd = 0 }) {
  bucket.requests += 1;
  bucket.promptTokens += promptTokens || 0;
  bucket.completionTokens += completionTokens || 0;
  bucket.totalTokens += (promptTokens || 0) + (completionTokens || 0);
  bucket.costUsd = Math.round((bucket.costUsd + (costUsd || 0)) * 1e6) / 1e6;
  bucket.lastUsed = new Date().toISOString();
}

export class UsageStore {
  constructor(dataDir) {
    this.path = path.join(dataDir, 'usage.json');
    this.data = this.#load();
    this.timer = null;
  }

  #load() {
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.path, 'utf8'));
    } catch {
      /* 首次启动 */
    }
    const data = {
      month: raw.month || monthKey(),
      keys: raw.keys || {},
      accounts: raw.accounts || {},
      daily: raw.daily || {},
      lifetime: raw.lifetime || { keys: {}, accounts: {} },
    };
    if (!data.lifetime.keys) data.lifetime.keys = {};
    if (!data.lifetime.accounts) data.lifetime.accounts = {};
    this.#rollover(data);
    return data;
  }

  #rollover(data) {
    const now = monthKey();
    if (data.month === now) return;
    data.month = now;
    data.keys = {};
    data.accounts = {};
    data.daily = {};
  }

  ensureCurrent() {
    this.#rollover(this.data);
  }

  record({ keyId, accountId, model, billingPool, usage, costUsd }) {
    this.ensureCurrent();
    const promptTokens = Number(usage?.prompt_tokens) || 0;
    const completionTokens = Number(usage?.completion_tokens) || 0;
    const payload = { promptTokens, completionTokens, costUsd };

    if (keyId) {
      this.data.keys[keyId] ||= emptyBucket();
      bump(this.data.keys[keyId], payload);
      this.data.lifetime.keys[keyId] ||= emptyBucket();
      bump(this.data.lifetime.keys[keyId], payload);
    }
    if (accountId) {
      this.data.accounts[accountId] ||= emptyBucket();
      bump(this.data.accounts[accountId], payload);
      this.data.lifetime.accounts[accountId] ||= emptyBucket();
      bump(this.data.lifetime.accounts[accountId], payload);
    }

    const day = dayKey();
    this.data.daily[day] ||= emptyBucket();
    bump(this.data.daily[day], payload);
    this.data.daily[day].models ||= {};
    if (model) {
      this.data.daily[day].models[model] ||= emptyBucket();
      bump(this.data.daily[day].models[model], payload);
    }
    const pool = billingPool === 'vibe' ? 'vibe' : 'api';
    this.data.daily[day].pools ||= {};
    this.data.daily[day].pools[pool] ||= emptyBucket();
    bump(this.data.daily[day].pools[pool], payload);

    this.scheduleSave();
  }

  keyUsage(keyId) {
    this.ensureCurrent();
    return this.data.keys[keyId] || emptyBucket();
  }

  accountUsage(accountId) {
    this.ensureCurrent();
    return this.data.accounts[accountId] || emptyBucket();
  }

  dailyUsage(days = 14) {
    this.ensureCurrent();
    const out = [];
    const now = new Date();
    for (let i = days - 1; i >= 0; i -= 1) {
      const d = new Date(now);
      d.setDate(now.getDate() - i);
      const k = dayKey(d);
      out.push({ date: k, ...(this.data.daily[k] || emptyBucket()) });
    }
    return out;
  }

  snapshot() {
    this.ensureCurrent();
    return {
      month: this.data.month,
      keys: this.data.keys,
      accounts: this.data.accounts,
      daily: this.dailyUsage(14),
      lifetime: this.data.lifetime,
    };
  }

  scheduleSave() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.save();
    }, 1500);
    this.timer.unref?.();
  }

  save() {
    try {
      const tmp = `${this.path}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.path);
    } catch (e) {
      console.warn('[usage] 保存失败：', e.message);
    }
  }
}

export class LogStore {
  constructor(dataDir, max = 500) {
    this.path = path.join(dataDir, 'logs.jsonl');
    this.max = Math.max(50, Number(max) || 500);
    this.buf = [];
    this.#load();
  }

  #load() {
    try {
      const lines = fs.readFileSync(this.path, 'utf8').split('\n').filter(Boolean);
      const tail = lines.slice(-this.max);
      this.buf = tail.map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      }).filter(Boolean);
      if (lines.length > this.max * 2) this.#rewrite();
    } catch {
      /* 无日志 */
    }
  }

  #rewrite() {
    try {
      const tmp = `${this.path}.tmp`;
      fs.writeFileSync(tmp, this.buf.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.path);
    } catch (e) {
      console.warn('[logs] 重写失败：', e.message);
    }
  }

  add(entry) {
    const item = { t: new Date().toISOString(), ...entry };
    this.buf.push(item);
    if (this.buf.length > this.max) this.buf.splice(0, this.buf.length - this.max);
    try {
      fs.appendFileSync(this.path, JSON.stringify(item) + '\n', { mode: 0o600 });
    } catch {
      /* 忽略磁盘错误 */
    }
    return item;
  }

  list(limit = 100) {
    return this.buf.slice(-Math.max(1, Math.min(limit, this.max))).reverse();
  }

  page(page = 1, pageSize = 20) {
    const size = Math.max(1, Math.min(200, Number(pageSize) || 20));
    const total = this.buf.length;
    const totalPages = Math.max(1, Math.ceil(total / size));
    const current = Math.max(1, Math.min(totalPages, Number(page) || 1));
    const end = total - (current - 1) * size;
    const start = Math.max(0, end - size);
    return {
      items: this.buf.slice(start, end).reverse(),
      total,
      page: current,
      pageSize: size,
      totalPages,
    };
  }

  dailyPoolCounts() {
    const map = {};
    for (const entry of this.buf) {
      if (!entry?.t || !entry?.billingPool) continue;
      if (!(entry.status >= 200 && entry.status < 300)) continue;
      const d = new Date(entry.t);
      if (Number.isNaN(d.getTime())) continue;
      const k = dayKey(d);
      map[k] ||= { api: 0, vibe: 0 };
      if (entry.billingPool === 'vibe') map[k].vibe += 1;
      else map[k].api += 1;
    }
    return map;
  }
}
