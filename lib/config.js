import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

export const DEFAULT_CONFIG = {
  port: Number(process.env.PORT || 3124),
  panel: {
    passwordHash: '',
    sessionSecret: '',
    sessionDays: 7,
  },
  upstream: {
    baseUrl: 'https://api.mistral.ai/v1',
    consoleBase: 'https://console.mistral.ai/api',
    outboundProxy: '',
    timeoutMs: 300000,
  },
  accounts: [],
  strategy: 'round-robin',
  keys: [],
  settings: {
    defaultModel: 'mistral-vibe-cli-latest',
    modelAllowlist: [],
    rateLimitPerMin: 0,
    maxLogs: 500,
    logBody: false,
    exposeBilling: true,
    // 出站计费池：vibe（默认）= 注入 metadata.call_source=vibe_code（记入 vibe_budget）；
    // api = 不加 metadata（记入 api_budget）。
    billingPool: 'vibe',
    // 上游全局并发上限（0 = 不限）与满并发排队超时（毫秒，0 = 直接 429）。
    upstreamMaxConcurrency: 0,
    upstreamQueueTimeoutMs: 10000,
  },
};

const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

function deepMerge(base, extra) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  if (!isObject(extra)) return out;
  for (const [k, v] of Object.entries(extra)) {
    out[k] = isObject(v) && isObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}

export const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
export const newApiKey = () => `mvk_${crypto.randomBytes(24).toString('hex')}`;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  try {
    const [scheme, salt, hash] = String(stored || '').split('$');
    if (scheme !== 'scrypt' || !salt || !hash) return false;
    const got = crypto.scryptSync(String(password), salt, 64);
    const want = Buffer.from(hash, 'hex');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function loadConfig() {
  ensureDir();
  const raw = readJson(CONFIG_PATH, {});
  const config = deepMerge(DEFAULT_CONFIG, raw);
  let changed = false;

  // 首次启动：从环境变量注入账号 / 面板密码
  if (!config.accounts.length && process.env.MISTRAL_KEY) {
    config.accounts.push({
      id: newId('acc'),
      name: process.env.MISTRAL_ACCOUNT_NAME || '主账号',
      key: String(process.env.MISTRAL_KEY).trim(),
      enabled: true,
      note: '',
      createdAt: new Date().toISOString(),
    });
    changed = true;
  }

  if (!config.panel.sessionSecret) {
    config.panel.sessionSecret = crypto.randomBytes(32).toString('hex');
    changed = true;
  }

  if (!config.panel.passwordHash) {
    const password = process.env.PANEL_PASSWORD || crypto.randomBytes(9).toString('base64url');
    config.panel.passwordHash = hashPassword(password);
    changed = true;
    if (!process.env.PANEL_PASSWORD) {
      const file = path.join(DATA_DIR, 'initial-password.txt');
      fs.writeFileSync(file, `${password}\n`, { mode: 0o600 });
      console.log(`[初始化] 已生成面板密码（仅本次显示，也已写入 ${file}）：${password}`);
    } else {
      console.log('[初始化] 已根据 PANEL_PASSWORD 设置面板密码。');
    }
  }

  // 环境变量覆盖（不落盘）
  if (process.env.PORT) config.port = Number(process.env.PORT);
  if (process.env.OUTBOUND_PROXY !== undefined) {
    config.upstream.outboundProxy = String(process.env.OUTBOUND_PROXY);
  }

  if (changed) saveConfig(config);
  return config;
}

export function saveConfig(config) {
  ensureDir();
  const tmp = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch {
    /* Windows 下忽略 */
  }
}

export function maskKey(key) {
  const s = String(key || '');
  if (s.length <= 14) return s ? `${s.slice(0, 4)}…` : '';
  return `${s.slice(0, 8)}…${s.slice(-4)}`;
}
