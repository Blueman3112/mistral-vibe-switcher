import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  DATA_DIR, loadConfig, saveConfig, hashPassword, verifyPassword,
  newId, newApiKey, maskKey,
} from './lib/config.js';
import { UsageStore, LogStore } from './lib/store.js';
import { KeyConcurrencyLimiter, UpstreamConcurrencyLimiter } from './lib/concurrency.js';
import { PoolDriftDetector } from './lib/pool-drift.js';
import {
  initOutboundProxy, fetchModels, fetchBudget, cachedModels, chatModels,
  costOf, upstreamFetch, invalidateCaches, mistralBody, applyCallSource,
} from './lib/mistral.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const VERSION = '0.1.0';

// 静态资源指纹：内容一变 URL 就变，避免 Cloudflare / 浏览器按 max-age 缓存
// 旧版 app.js / style.css，导致部署后仍跑旧前端。
const ASSET_V = (() => {
  const h = crypto.createHash('sha1');
  for (const f of ['app.js', 'style.css']) {
    try { h.update(fs.readFileSync(path.join(PUBLIC_DIR, f))); } catch { /* 缺失文件忽略 */ }
  }
  return h.digest('hex').slice(0, 10);
})();

const config = loadConfig();
const usage = new UsageStore(DATA_DIR);
const logs = new LogStore(DATA_DIR, config.settings.maxLogs);
const keyLimiter = new KeyConcurrencyLimiter();
const upstreamLimiter = new UpstreamConcurrencyLimiter();
const poolDrift = new PoolDriftDetector();

await initOutboundProxy(config);

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function sendJSON(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function sendError(res, status, message, type = 'invalid_request_error', code = null) {
  sendJSON(res, status, { error: { message, type, code, param: null } });
}

function readBody(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJSON(req, limit) {
  const raw = await readBody(req, limit);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 });
  }
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const hmac = (data) => crypto.createHmac('sha256', config.panel.sessionSecret).update(data).digest('base64url');

function makeSession() {
  const exp = Date.now() + (Number(config.panel.sessionDays) || 7) * 86400000;
  return `${exp}.${hmac(`panel:${exp}`)}`;
}

function sessionOK(token) {
  const [expStr, sig] = String(token || '').split('.');
  const exp = Number(expStr);
  if (!exp || !sig || exp < Date.now()) return false;
  const want = hmac(`panel:${exp}`);
  const a = Buffer.from(sig);
  const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function panelAuthed(req) {
  return sessionOK(parseCookies(req).mvs);
}

function requirePanel(req, res) {
  if (panelAuthed(req)) return true;
  sendError(res, 401, '未登录', 'authentication_error');
  return false;
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function extractApiKey(req) {
  const auth = String(req.headers.authorization || '');
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  const x = req.headers['x-api-key'];
  if (x) return String(x).trim();
  return '';
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function findKey(raw) {
  if (!raw) return null;
  return config.keys.find((k) => safeEqual(k.key, raw)) || null;
}

/* ------------------------------------------------------------------ */
/* 限流 / 额度                                                         */
/* ------------------------------------------------------------------ */

const rateBuckets = new Map();

function rateLimited(keyId) {
  const limit = Number(config.settings.rateLimitPerMin) || 0;
  if (!limit) return false;
  const now = Date.now();
  const arr = (rateBuckets.get(keyId) || []).filter((t) => now - t < 60000);
  if (arr.length >= limit) {
    rateBuckets.set(keyId, arr);
    return true;
  }
  arr.push(now);
  rateBuckets.set(keyId, arr);
  return false;
}

function keyBlocked(key) {
  if (!key.enabled) return { status: 403, message: '该密钥已被禁用' };
  if (key.expiresAt && Date.now() > new Date(key.expiresAt).getTime()) {
    return { status: 403, message: '该密钥已过期' };
  }
  const quota = Number(key.quotaUsd) || 0;
  if (quota > 0) {
    const used = usage.keyUsage(key.id).costUsd;
    if (used >= quota) {
      const money = (n) => `$${Number(n).toFixed(Number(n) < 0.01 ? 6 : 2)}`;
      return { status: 429, message: `该密钥本月额度已用尽（${money(used)} / ${money(quota)}）` };
    }
  }
  return null;
}

function patternMatch(list, model) {
  return list.some((p) => (p === '*' ? true
    : p.endsWith('*') ? String(model).startsWith(p.slice(0, -1))
      : p === model));
}

function modelAllowed(model) {
  const list = config.settings.modelAllowlist || [];
  return !list.length || patternMatch(list, model);
}

// 用户 Key 自己的白名单：留空 = 不额外限制（仍受全局白名单约束）。
function keyModelAllowed(key, model) {
  const list = key?.modelAllowlist || [];
  return !list.length || patternMatch(list, model);
}

function normalizeAllowlist(v) {
  const arr = Array.isArray(v) ? v : String(v ?? '').split(/[\n,]/);
  return [...new Set(arr.map((x) => String(x).trim()).filter(Boolean))].slice(0, 200);
}

function parseBoundedInt(val, fallback, min, max) {
  if (val === '' || val === null || val === undefined) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

// 客户端可能照抄 Claude Code / magpie 的模型写法（provider/model[1m]）。
// magpie 会在调用 provider 前剥掉前缀和 [1m]；直连网关时我们也做同样的事，
// 让两条链路的模型字段口径一致。原始值仍记录在 requestedModel 里。
const PROVIDER_PREFIXES = new Set(['ownmistral', 'mistral-vibe', 'mistral', 'openai']);

function normalizeModelId(model) {
  let m = String(model || '').trim();
  m = m.replace(/\[1m\]$/i, '');
  const slash = m.indexOf('/');
  if (slash > 0 && PROVIDER_PREFIXES.has(m.slice(0, slash).toLowerCase())) {
    m = m.slice(slash + 1);
  }
  return m;
}

/* ------------------------------------------------------------------ */
/* 上游账号选择与故障转移                                              */
/* ------------------------------------------------------------------ */

let rrIndex = 0;

function orderedAccounts() {
  const enabled = config.accounts.filter((a) => a.enabled && a.key);
  if (!enabled.length) return [];
  if (config.strategy === 'least-used') {
    return [...enabled].sort(
      (a, b) => usage.accountUsage(a.id).requests - usage.accountUsage(b.id).requests,
    );
  }
  const start = rrIndex++ % enabled.length;
  return [...enabled.slice(start), ...enabled.slice(0, start)];
}

const RETRY_STATUS = new Set([401, 403, 408, 409, 425, 429]);

async function openUpstream(suffix, { method = 'POST', body, signal } = {}) {
  const accounts = orderedAccounts();
  if (!accounts.length) {
    return { res: null, account: null, tried: [], error: { status: 503, text: '尚未配置可用的 Mistral 账号' } };
  }
  const tried = [];
  let lastError = null;
  for (const account of accounts) {
    const started = Date.now();
    try {
      const res = await upstreamFetch(config, account, suffix, { method, body, signal });
      if (res.ok) return { res, account, tried };
      const text = await res.text().catch(() => '');
      tried.push({ account: account.name, status: res.status, ms: Date.now() - started });
      lastError = { status: res.status, text };
      const retryable = RETRY_STATUS.has(res.status) || res.status >= 500;
      if (!retryable) return { res: null, account, tried, error: lastError };
    } catch (e) {
      tried.push({ account: account.name, status: 'ERR', ms: Date.now() - started, error: e.message });
      lastError = { status: 502, text: e.message };
    }
  }
  return { res: null, account: null, tried, error: lastError };
}

/* ------------------------------------------------------------------ */
/* 请求记录                                                            */
/* ------------------------------------------------------------------ */

function recordRequest({ key, account, model, requestedModel, transformed, billingPool, status, ms, stream, usage: u, cost, error }) {
  const promptTokens = Number(u?.prompt_tokens) || 0;
  const completionTokens = Number(u?.completion_tokens) || 0;
  if (u) {
    usage.record({
      keyId: key?.id,
      accountId: account?.id,
      model,
      billingPool,
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
      costUsd: cost || 0,
    });
  }
  if (status >= 200 && status < 300 && billingPool) {
    poolDrift.recordSuccess(billingPool);
  }
  logs.add({
    keyId: key?.id || null,
    keyName: key?.name || null,
    accountId: account?.id || null,
    accountName: account?.name || null,
    requestedModel: requestedModel || null,
    transformed: !!transformed,
    billingPool: billingPool || null,
    model,
    status,
    ms,
    stream: !!stream,
    promptTokens,
    completionTokens,
    costUsd: cost || 0,
    error: error ? String(error).slice(0, 300) : null,
  });
}

/* ------------------------------------------------------------------ */
/* OpenAI 兼容代理                                                     */
/* ------------------------------------------------------------------ */

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-api-key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}

function authApi(req, res) {
  const key = findKey(extractApiKey(req));
  if (!key) {
    sendError(res, 401, '无效的 API Key', 'authentication_error');
    return null;
  }
  const blocked = keyBlocked(key);
  if (blocked) {
    sendError(res, blocked.status, blocked.message, 'rate_limit_error');
    return null;
  }
  if (rateLimited(key.id)) {
    sendError(res, 429, '请求过于频繁，请稍后再试', 'rate_limit_error');
    return null;
  }
  return key;
}

async function handleProxy(req, res, suffix, { allowStream = true } = {}) {
  const started = Date.now();
  const key = authApi(req, res);
  if (!key) return;

  let raw;
  try {
    raw = await readBody(req);
  } catch (e) {
    return sendError(res, e.status || 400, e.message);
  }
  let body;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return sendError(res, 400, '请求体不是合法 JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendError(res, 400, '请求体必须是 JSON 对象');
  }

  const requestedModel = String(body.model || config.settings.defaultModel || '');
  const model = normalizeModelId(requestedModel);
  if (!model) return sendError(res, 400, '缺少 model 字段');
  if (!modelAllowed(model)) {
    return sendError(res, 403, `模型 ${model} 不在允许列表中`, 'permission_error');
  }
  if (!keyModelAllowed(key, model)) {
    return sendError(res, 403, `模型 ${model} 不在该密钥的白名单中`, 'permission_error');
  }
  const stream = allowStream && body.stream === true;

  // 聊天请求先做思考字段归一化；无需改写时 mistralBody 返回原始字符串，
  // 因此普通请求是字节级透传，不做重新序列化。
  let forwardBody = suffix === '/chat/completions' ? mistralBody(raw) : raw;
  // 模型名被归一化，或客户端没传 model（用默认模型兜底）时，把最终模型写回请求体。
  if (model !== requestedModel || body.model === undefined || body.model === '') {
    body.model = model;
    const rewritten = JSON.stringify(body);
    forwardBody = suffix === '/chat/completions' ? mistralBody(rewritten) : rewritten;
  }
  const billingPool = config.settings.billingPool === 'api' ? 'api' : 'vibe';
  if (billingPool === 'vibe') forwardBody = applyCallSource(forwardBody);
  const transformed = forwardBody !== raw;

  const keySlot = keyLimiter.tryAcquire(key.id, key.maxConcurrency);
  if (!keySlot.ok) {
    const msg = `该密钥同时进行请求数已达上限（${keySlot.current}/${keySlot.limit}），请稍后重试`;
    recordRequest({
      key, account: null, model, requestedModel, transformed, billingPool,
      status: 429, ms: Date.now() - started, stream, error: 'key_concurrency_limit',
    });
    res.setHeader('Retry-After', '1');
    return sendError(res, 429, msg, 'rate_limit_error', 'key_concurrency_limit');
  }

  try {
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.on('close', onClose);

    try {
      const upSlot = await upstreamLimiter.acquire({
        getLimit: () => config.settings.upstreamMaxConcurrency,
        queueTimeoutMs: config.settings.upstreamQueueTimeoutMs,
        signal: controller.signal,
      });
      if (!upSlot.ok) {
        if (upSlot.reason === 'aborted') {
          recordRequest({
            key, account: null, model, requestedModel, transformed, billingPool,
            status: 499, ms: Date.now() - started, stream, error: 'client_aborted_in_queue',
          });
          return;
        }
        const msg = upSlot.reason === 'timeout'
          ? `上游并发繁忙，排队等待 ${config.settings.upstreamQueueTimeoutMs}ms 超时，请稍后重试`
          : `上游全局并发已达上限（${upSlot.active}/${upSlot.limit}），请稍后重试`;
        recordRequest({
          key, account: null, model, requestedModel, transformed, billingPool,
          status: 429, ms: Date.now() - started, stream, error: `upstream_concurrency_${upSlot.reason}`,
        });
        res.setHeader('Retry-After', '2');
        return sendError(res, 429, msg, 'rate_limit_error', 'upstream_concurrency_limit');
      }

      try {
        const { res: up, account, error } = await openUpstream(suffix, {
          body: forwardBody,
          signal: controller.signal,
        });

        if (!up) {
          const status = error?.status >= 400 && error?.status < 600 ? error.status : 502;
          recordRequest({
            key, account, model, requestedModel, transformed, billingPool, status, ms: Date.now() - started, stream, error: error?.text,
          });
          // 上游错误本身就是 OpenAI 兼容的 JSON（如 {"object":"error","message":...}），
          // 原样透传，避免客户端拿到被二次字符串化的 message。
          try {
            const parsed = JSON.parse(error?.text || '');
            if (parsed && typeof parsed === 'object') return sendJSON(res, status, parsed);
          } catch {
            /* 非 JSON，走下面的包装 */
          }
          return sendError(res, status, error?.text || '上游请求失败', 'upstream_error');
        }

        if (!stream) {
          const text = await up.text().catch((e) => {
            recordRequest({ key, account, model, requestedModel, transformed, billingPool, status: 502, ms: Date.now() - started, stream, error: e.message });
            return null;
          });
          if (text === null) {
            return sendError(res, 502, '读取上游响应失败', 'upstream_error');
          }
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* 非 JSON 原样透传 */
          }
          const realModel = json?.model || model;
          const u = json?.usage || null;
          const cost = costOf(realModel, u);
          recordRequest({
            key, account, model: realModel, requestedModel, transformed, billingPool, status: up.status, ms: Date.now() - started, stream: false, usage: u, cost,
          });
          res.writeHead(up.status, {
            'Content-Type': up.headers.get('content-type') || 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Length': Buffer.byteLength(text),
          });
          res.end(text);
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();

        const reader = up.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let usageObj = null;
        let modelOut = model;
        let completionChars = 0;

        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(Buffer.from(value));
            buf += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (!line.startsWith('data:')) continue;
              const data = line.slice(5).trim();
              if (!data || data === '[DONE]') continue;
              try {
                const j = JSON.parse(data);
                if (j.usage) usageObj = j.usage;
                if (j.model) modelOut = j.model;
                const delta = j.choices?.[0]?.delta;
                if (delta?.content) completionChars += String(delta.content).length;
              } catch {
                /* 忽略非 JSON 行 */
              }
            }
          }
        } catch (e) {
          if (!controller.signal.aborted) console.warn('[stream] 上游中断：', e.message);
        } finally {
          res.end();
        }

        if (!usageObj) {
          const promptChars = JSON.stringify(body.messages ?? body.prompt ?? '').length;
          usageObj = {
            prompt_tokens: Math.max(1, Math.ceil(promptChars / 4)),
            completion_tokens: Math.max(0, Math.ceil(completionChars / 4)),
            estimated: true,
          };
        }
        const cost = costOf(modelOut, usageObj);
        recordRequest({
          key, account, model: modelOut, requestedModel, transformed, billingPool, status: 200, ms: Date.now() - started, stream: true, usage: usageObj, cost,
        });
      } finally {
        upSlot.release();
      }
    } finally {
      res.removeListener('close', onClose);
    }
  } finally {
    keySlot.release();
  }
}

async function handleModels(req, res) {
  const key = authApi(req, res);
  if (!key) return;
  let models = cachedModels();
  if (!models.length) {
    try {
      models = await fetchModels(config, orderedAccounts()[0] || config.accounts[0]);
    } catch (e) {
      return sendError(res, 502, e.message, 'upstream_error');
    }
  }
  const data = models
    .filter((m) => modelAllowed(m.id) && keyModelAllowed(key, m.id))
    .map((m) => ({
      id: m.id,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: 'mistral',
      max_context_length: m.max_context_length,
      capabilities: m.capabilities,
      billing_model_name: m.billing_model_name,
      aliases: m.aliases,
    }));
  sendJSON(res, 200, { object: 'list', data });
}

async function handleBilling(req, res, suffix) {
  const key = authApi(req, res);
  if (!key) return;
  const account = orderedAccounts()[0] || config.accounts.find((a) => a.enabled);
  if (!account) return sendError(res, 503, '尚未配置可用账号', 'upstream_error');
  try {
    const up = await upstreamFetch(config, account, suffix, { method: 'GET' });
    const text = await up.text();
    res.writeHead(up.status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(text);
  } catch (e) {
    sendError(res, 502, e.message, 'upstream_error');
  }
}

/* ------------------------------------------------------------------ */
/* 控制台 API                                                          */
/* ------------------------------------------------------------------ */

const withTimeout = (promise, ms, fallback = null) => Promise.race([
  promise.catch(() => fallback),
  new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
]);

function publicState() {
  const snap = usage.snapshot();
  const logPools = logs.dailyPoolCounts();
  const daily = (snap.daily || []).map((d) => {
    const totalReq = Number(d.requests) || 0;
    const recVibe = Number(d.pools?.vibe?.requests) || 0;
    const recApi = Number(d.pools?.api?.requests) || 0;
    const logVibe = Number(logPools[d.date]?.vibe) || 0;
    const vibeReq = Math.min(totalReq, Math.max(recVibe, logVibe));
    const apiReq = Math.max(0, totalReq - vibeReq);
    // 保留原始 pools 结构并附带归一化后的按池请求计数，供前端堆叠柱图使用。
    return {
      ...d,
      poolRequests: {
        api: recApi > 0 && recApi + recVibe === totalReq ? recApi : apiReq,
        vibe: recApi > 0 && recApi + recVibe === totalReq ? recVibe : vibeReq,
      },
    };
  });
  return {
    version: VERSION,
    config: {
      port: config.port,
      strategy: config.strategy,
      settings: config.settings,
      upstream: {
        baseUrl: config.upstream.baseUrl,
        timeoutMs: config.upstream.timeoutMs,
        outboundProxy: config.upstream.outboundProxy,
      },
      accounts: config.accounts.map((a) => ({
        id: a.id,
        name: a.name,
        keyMasked: maskKey(a.key),
        enabled: a.enabled,
        note: a.note || '',
        createdAt: a.createdAt || null,
        usage: usage.accountUsage(a.id),
      })),
      keys: config.keys.map((k) => ({
        id: k.id,
        name: k.name,
        key: k.key,
        enabled: k.enabled,
        quotaUsd: Number(k.quotaUsd) || 0,
        maxConcurrency: Number(k.maxConcurrency) || 0,
        inFlight: keyLimiter.inFlight(k.id),
        expiresAt: k.expiresAt || null,
        modelAllowlist: k.modelAllowlist || [],
        createdAt: k.createdAt || null,
        usage: usage.keyUsage(k.id),
      })),
    },
    usage: { ...snap, daily },
    runtime: {
      upstreamActive: upstreamLimiter.active,
      upstreamQueued: upstreamLimiter.queued,
    },
  };
}

async function apiState(req, res, url) {
  if (!requirePanel(req, res)) return;
  const force = url.searchParams.get('force') === '1';
  const state = publicState();
  const account = config.accounts.find((a) => a.enabled) || null;
  let models = cachedModels();
  if (account && (!models.length || force)) {
    models = (await withTimeout(fetchModels(config, account, { force }), 8000, models)) || models;
  }
  state.models = models.map((m) => ({
    id: m.id,
    max_context_length: m.max_context_length,
    billing_model_name: m.billing_model_name,
    capabilities: m.capabilities,
  }));
  state.budget = account ? await withTimeout(fetchBudget(config, account, { force }), 8000, null) : null;
  const activePool = config.settings.billingPool === 'api' ? 'api' : 'vibe';
  if (account && state.budget?.budget) {
    poolDrift.observe({ accountId: account.id, billingPool: activePool, budget: state.budget.budget });
  } else if (activePool !== 'vibe') {
    poolDrift.reset();
  }
  state.poolDrift = poolDrift.status();
  sendJSON(res, 200, state);
}

async function apiLogin(req, res) {
  if (!sameOrigin(req)) return sendError(res, 403, '跨站请求被拒绝');
  const { password } = await readJSON(req, 64 * 1024);
  if (!verifyPassword(password, config.panel.passwordHash)) {
    await new Promise((r) => setTimeout(r, 400));
    return sendError(res, 401, '密码错误');
  }
  const secure = req.headers['x-forwarded-proto'] === 'https' || !!req.socket.encrypted;
  const maxAge = (Number(config.panel.sessionDays) || 7) * 86400;
  res.setHeader(
    'Set-Cookie',
    `mvs=${makeSession()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`,
  );
  sendJSON(res, 200, { ok: true });
}

async function apiLogout(req, res) {
  res.setHeader('Set-Cookie', 'mvs=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  sendJSON(res, 200, { ok: true });
}

async function apiAccounts(req, res) {
  if (!requirePanel(req, res)) return;
  if (!sameOrigin(req)) return sendError(res, 403, '跨站请求被拒绝');
  const body = await readJSON(req, 256 * 1024);
  const action = String(body.action || '');

  if (action === 'add') {
    const key = String(body.key || '').trim();
    if (!key) return sendError(res, 400, '缺少 Mistral Key');
    const account = {
      id: newId('acc'),
      name: String(body.name || '未命名账号').slice(0, 60),
      key,
      enabled: true,
      note: String(body.note || '').slice(0, 200),
      createdAt: new Date().toISOString(),
    };
    config.accounts.push(account);
    saveConfig(config);
    invalidateCaches();
    return sendJSON(res, 200, { ok: true, id: account.id });
  }

  const account = config.accounts.find((a) => a.id === body.id);
  if (!account) return sendError(res, 404, '账号不存在');

  if (action === 'update') {
    if (body.name !== undefined) account.name = String(body.name).slice(0, 60);
    if (body.note !== undefined) account.note = String(body.note).slice(0, 200);
    if (body.key !== undefined && String(body.key).trim()) {
      account.key = String(body.key).trim();
      invalidateCaches();
    }
    if (body.enabled !== undefined) account.enabled = !!body.enabled;
    saveConfig(config);
    return sendJSON(res, 200, { ok: true });
  }

  if (action === 'delete') {
    config.accounts = config.accounts.filter((a) => a.id !== account.id);
    saveConfig(config);
    invalidateCaches();
    return sendJSON(res, 200, { ok: true });
  }

  if (action === 'test') {
    const started = Date.now();
    try {
      const up = await upstreamFetch(config, account, '/models', { method: 'GET' });
      const text = await up.text();
      let count = 0;
      try {
        count = JSON.parse(text)?.data?.length || 0;
      } catch {
        /* ignore */
      }
      return sendJSON(res, 200, {
        ok: up.ok,
        status: up.status,
        ms: Date.now() - started,
        models: count,
        error: up.ok ? null : text.slice(0, 300),
      });
    } catch (e) {
      return sendJSON(res, 200, { ok: false, status: 0, ms: Date.now() - started, error: e.message });
    }
  }

  return sendError(res, 400, `未知操作：${action}`);
}

async function apiKeys(req, res) {
  if (!requirePanel(req, res)) return;
  if (!sameOrigin(req)) return sendError(res, 403, '跨站请求被拒绝');
  const body = await readJSON(req, 256 * 1024);
  const action = String(body.action || '');

  if (action === 'add') {
    const name = String(body.name || '').trim();
    if (!name) return sendError(res, 400, '缺少用户名称');
    const item = {
      id: newId('k'),
      name: name.slice(0, 60),
      key: newApiKey(),
      enabled: true,
      quotaUsd: Math.max(0, Number(body.quotaUsd) || 0),
      maxConcurrency: parseBoundedInt(body.maxConcurrency, 0, 0, 1000),
      expiresAt: body.expiresAt ? new Date(body.expiresAt).toISOString() : null,
      modelAllowlist: normalizeAllowlist(body.modelAllowlist),
      createdAt: new Date().toISOString(),
    };
    config.keys.push(item);
    saveConfig(config);
    return sendJSON(res, 200, { ok: true, key: item.key, id: item.id });
  }

  const item = config.keys.find((k) => k.id === body.id);
  if (!item) return sendError(res, 404, '密钥不存在');

  if (action === 'update') {
    if (body.name !== undefined) item.name = String(body.name).slice(0, 60);
    if (body.quotaUsd !== undefined) item.quotaUsd = Math.max(0, Number(body.quotaUsd) || 0);
    if (body.maxConcurrency !== undefined) {
      item.maxConcurrency = parseBoundedInt(body.maxConcurrency, 0, 0, 1000);
    }
    if (body.modelAllowlist !== undefined) item.modelAllowlist = normalizeAllowlist(body.modelAllowlist);
    if (body.expiresAt !== undefined) {
      item.expiresAt = body.expiresAt ? new Date(body.expiresAt).toISOString() : null;
    }
    if (body.enabled !== undefined) item.enabled = !!body.enabled;
    saveConfig(config);
    return sendJSON(res, 200, { ok: true });
  }

  if (action === 'delete') {
    config.keys = config.keys.filter((k) => k.id !== item.id);
    saveConfig(config);
    return sendJSON(res, 200, { ok: true });
  }

  if (action === 'reset') {
    usage.ensureCurrent();
    usage.data.keys[item.id] = {
      requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0, lastUsed: null,
    };
    usage.scheduleSave();
    return sendJSON(res, 200, { ok: true });
  }

  return sendError(res, 400, `未知操作：${action}`);
}

async function apiSettings(req, res) {
  if (!requirePanel(req, res)) return;
  if (!sameOrigin(req)) return sendError(res, 403, '跨站请求被拒绝');
  const body = await readJSON(req, 256 * 1024);
  const s = body.settings || {};
  const next = { ...config.settings };
  if (s.defaultModel !== undefined) next.defaultModel = String(s.defaultModel).slice(0, 120);
  if (s.modelAllowlist !== undefined) {
    next.modelAllowlist = normalizeAllowlist(s.modelAllowlist);
  }
  if (s.rateLimitPerMin !== undefined) next.rateLimitPerMin = Math.max(0, Number(s.rateLimitPerMin) || 0);
  if (s.maxLogs !== undefined) next.maxLogs = Math.max(50, Math.min(5000, Number(s.maxLogs) || 500));
  if (s.logBody !== undefined) next.logBody = !!s.logBody;
  if (s.exposeBilling !== undefined) next.exposeBilling = !!s.exposeBilling;
  const prevPool = config.settings.billingPool === 'api' ? 'api' : 'vibe';
  if (s.billingPool !== undefined) next.billingPool = s.billingPool === 'api' ? 'api' : 'vibe';
  if (s.upstreamMaxConcurrency !== undefined) {
    next.upstreamMaxConcurrency = parseBoundedInt(s.upstreamMaxConcurrency, 0, 0, 1000);
  }
  if (s.upstreamQueueTimeoutMs !== undefined) {
    next.upstreamQueueTimeoutMs = parseBoundedInt(s.upstreamQueueTimeoutMs, 10000, 0, 120000);
  }
  config.settings = next;
  if ((config.settings.billingPool === 'api' ? 'api' : 'vibe') !== prevPool) {
    poolDrift.reset();
  }
  upstreamLimiter.drain(config.settings.upstreamMaxConcurrency);

  if (body.strategy !== undefined) {
    config.strategy = body.strategy === 'least-used' ? 'least-used' : 'round-robin';
  }
  if (body.upstream && typeof body.upstream === 'object') {
    if (body.upstream.baseUrl) config.upstream.baseUrl = String(body.upstream.baseUrl).replace(/\/+$/, '');
    if (body.upstream.outboundProxy !== undefined) {
      config.upstream.outboundProxy = String(body.upstream.outboundProxy).trim();
    }
    if (body.upstream.timeoutMs !== undefined) {
      config.upstream.timeoutMs = Math.max(10000, Number(body.upstream.timeoutMs) || 300000);
    }
    invalidateCaches();
  }
  saveConfig(config);
  sendJSON(res, 200, { ok: true, settings: config.settings, strategy: config.strategy });
}

async function apiPassword(req, res) {
  if (!requirePanel(req, res)) return;
  if (!sameOrigin(req)) return sendError(res, 403, '跨站请求被拒绝');
  const { current, next } = await readJSON(req, 64 * 1024);
  if (!verifyPassword(current, config.panel.passwordHash)) {
    await new Promise((r) => setTimeout(r, 400));
    return sendError(res, 401, '当前密码错误');
  }
  if (!next || String(next).length < 8) return sendError(res, 400, '新密码至少 8 位');
  config.panel.passwordHash = hashPassword(String(next));
  saveConfig(config);
  sendJSON(res, 200, { ok: true });
}

async function apiTest(req, res) {
  if (!requirePanel(req, res)) return;
  if (!sameOrigin(req)) return sendError(res, 403, '跨站请求被拒绝');
  const body = await readJSON(req, 256 * 1024);
  const model = String(body.model || config.settings.defaultModel || '');
  const prompt = String(body.prompt || '用一句话介绍你自己。').slice(0, 8000);
  if (!model) return sendError(res, 400, '缺少 model');
  const started = Date.now();
  const { res: up, account, error } = await openUpstream('/chat/completions', {
    body: {
      model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: Math.max(16, Math.min(2048, Number(body.max_tokens) || 256)),
    },
  });
  if (!up) {
    recordRequest({ key: null, account, model, requestedModel: model, billingPool: 'api', status: error?.status || 502, ms: Date.now() - started, stream: false, error: error?.text });
    return sendError(res, error?.status >= 400 ? error.status : 502, error?.text || '上游请求失败', 'upstream_error');
  }
  const text = await up.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* ignore */
  }
  const u = json?.usage || null;
  const cost = costOf(json?.model || model, u);
  recordRequest({
    key: null, account, model: json?.model || model, requestedModel: model, billingPool: 'api', status: up.status, ms: Date.now() - started, stream: false, usage: u, cost,
  });
  sendJSON(res, 200, {
    ok: up.ok,
    status: up.status,
    ms: Date.now() - started,
    model: json?.model || model,
    content: json?.choices?.[0]?.message?.content ?? null,
    usage: u,
    costUsd: cost,
    error: up.ok ? null : text.slice(0, 500),
  });
}

async function apiLogs(req, res, url) {
  if (!requirePanel(req, res)) return;
  if (url.searchParams.has('page') || url.searchParams.has('pageSize')) {
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
    const pageSize = Math.max(1, Math.min(200, Number(url.searchParams.get('pageSize')) || 20));
    const paged = logs.page(page, pageSize);
    return sendJSON(res, 200, {
      logs: paged.items,
      total: paged.total,
      page: paged.page,
      pageSize: paged.pageSize,
      totalPages: paged.totalPages,
    });
  }
  const limit = Math.max(1, Math.min(1000, Number(url.searchParams.get('limit')) || 200));
  const items = logs.list(limit);
  sendJSON(res, 200, {
    logs: items,
    total: logs.buf.length,
    page: 1,
    pageSize: items.length,
    totalPages: 1,
  });
}

async function apiBudget(req, res, url) {
  if (!requirePanel(req, res)) return;
  const account = config.accounts.find((a) => a.enabled);
  if (!account) return sendError(res, 503, '尚未配置可用账号');
  const force = url.searchParams.get('force') === '1';
  const resetDrift = url.searchParams.get('resetDrift') === '1';
  const data = await withTimeout(fetchBudget(config, account, { force }), 15000, null);
  if (!data) return sendError(res, 504, '读取上游预算超时');
  const activePool = config.settings.billingPool === 'api' ? 'api' : 'vibe';
  if (resetDrift) poolDrift.reset();
  if (data.budget) {
    poolDrift.observe({ accountId: account.id, billingPool: activePool, budget: data.budget });
  }
  sendJSON(res, 200, { ...data, poolDrift: poolDrift.status() });
}

async function apiModels(req, res, url) {
  if (!requirePanel(req, res)) return;
  const account = config.accounts.find((a) => a.enabled);
  if (!account) return sendError(res, 503, '尚未配置可用账号');
  const force = url.searchParams.get('force') === '1';
  try {
    const models = await fetchModels(config, account, { force });
    sendJSON(res, 200, {
      models: chatModels(models).map((m) => ({
        id: m.id,
        max_context_length: m.max_context_length,
        billing_model_name: m.billing_model_name,
        capabilities: m.capabilities,
      })),
    });
  } catch (e) {
    sendError(res, 502, e.message, 'upstream_error');
  }
}

/* ------------------------------------------------------------------ */
/* 静态文件与路由                                                      */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(path.join(PUBLIC_DIR, rel));
  if (!resolved.startsWith(path.resolve(PUBLIC_DIR))) {
    return sendError(res, 403, 'Forbidden');
  }
  fs.readFile(resolved, (err, data) => {
    if (err) return sendError(res, 404, 'Not found');
    const ext = path.extname(resolved);
    // HTML 里的 __ASSET_V__ 在响应时替换成当前资源指纹。
    if (ext === '.html') {
      data = Buffer.from(data.toString('utf8').replaceAll('__ASSET_V__', ASSET_V));
    }
    const noCache = pathname === '/' || ext === '.html' || ext === '.js' || ext === '.css';
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': noCache ? 'no-cache' : 'public, max-age=60',
    });
    res.end(data);
  });
}

async function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  if (req.method === 'OPTIONS') {
    setCors(res);
    res.writeHead(204);
    return res.end();
  }

  if (p === '/health') return sendJSON(res, 200, { ok: true, version: VERSION });

  if (p === '/api/login' && req.method === 'POST') return apiLogin(req, res);
  if (p === '/api/logout' && req.method === 'POST') return apiLogout(req, res);
  if (p === '/api/me') return sendJSON(res, 200, { authed: panelAuthed(req) });
  if (p === '/api/state') return apiState(req, res, url);
  if (p === '/api/accounts' && req.method === 'POST') return apiAccounts(req, res);
  if (p === '/api/keys' && req.method === 'POST') return apiKeys(req, res);
  if (p === '/api/settings' && req.method === 'POST') return apiSettings(req, res);
  if (p === '/api/password' && req.method === 'POST') return apiPassword(req, res);
  if (p === '/api/test' && req.method === 'POST') return apiTest(req, res);
  if (p === '/api/logs') return apiLogs(req, res, url);
  if (p === '/api/budget') return apiBudget(req, res, url);
  if (p === '/api/models') return apiModels(req, res, url);

  if (p.startsWith('/v1/')) {
    setCors(res);
    if (p === '/v1/models' && req.method === 'GET') return handleModels(req, res);
    if (p === '/v1/chat/completions' && req.method === 'POST') return handleProxy(req, res, '/chat/completions');
    if (p === '/v1/embeddings' && req.method === 'POST') {
      return handleProxy(req, res, '/embeddings', { allowStream: false });
    }
    if (p === '/v1/fim/completions' && req.method === 'POST') return handleProxy(req, res, '/fim/completions');
    if (p === '/v1/billing/budget' && req.method === 'GET') return handleBilling(req, res, '/billing/budget');
    if (p === '/v1/billing/subscription' && req.method === 'GET') {
      return handleBilling(req, res, '/billing/subscription');
    }
    if (p === '/v1/me' && req.method === 'GET') {
      const key = authApi(req, res);
      if (!key) return;
      return sendJSON(res, 200, {
        id: key.id,
        name: key.name,
        enabled: key.enabled,
        quotaUsd: Number(key.quotaUsd) || 0,
        maxConcurrency: Number(key.maxConcurrency) || 0,
        expiresAt: key.expiresAt || null,
        modelAllowlist: key.modelAllowlist || [],
        usage: usage.keyUsage(key.id),
      });
    }
    return sendError(res, 404, `未知接口：${p}`, 'not_found_error');
  }

  if (req.method === 'GET') return serveStatic(req, res, p);
  return sendError(res, 404, 'Not found');
}

const server = http.createServer((req, res) => {
  handler(req, res).catch((e) => {
    console.error('[错误]', e);
    if (!res.headersSent) sendError(res, e.status || 500, e.message || '服务器内部错误');
    else res.end();
  });
});

server.listen(config.port, '0.0.0.0', () => {
  const accounts = config.accounts.filter((a) => a.enabled).length;
  console.log(`[启动] Mistral Vibe 分发控制台 v${VERSION}`);
  console.log(`[启动] 监听 0.0.0.0:${config.port}，可用账号 ${accounts} 个，用户密钥 ${config.keys.length} 个`);
});

function shutdown() {
  console.log('[退出] 保存用量数据…');
  usage.save();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
