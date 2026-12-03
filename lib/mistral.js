// Mistral 上游访问层：模型列表、预算读取、OpenAI 兼容转发、按 token 估算费用。
// 价格来自 https://docs.mistral.ai/inference/pricing（USD / 1M tokens，standard 档）。

const PRICES = {
  'mistral-large-4': { input: 0.7, output: 2.1, cacheRead: 0.07 },
  'mistral-large-4-0': { input: 0.7, output: 2.1, cacheRead: 0.07 },
  'mistral-large-4-0-a': { input: 0.7, output: 2.1, cacheRead: 0.07 },
  'mistral-small-2603': { input: 0.15, output: 0.6, cacheRead: 0.015 },
  'ministral-14b-2512': { input: 0.2, output: 0.2, cacheRead: 0.02 },
  'ministral-8b-2512': { input: 0.15, output: 0.15, cacheRead: 0.015 },
  'ministral-3b-2512': { input: 0.1, output: 0.1, cacheRead: 0.01 },
  'codestral-2508': { input: 0.3, output: 0.9, cacheRead: 0.03 },
  'zai-glm-5-3': { input: 1.4, output: 4.4, cacheRead: 0.14 },
  'zai-glm-5-3-flash': { input: 0.15, output: 0.5, cacheRead: 0.03 },
  'zai-glm-5-2': { input: 1.4, output: 4.4, cacheRead: 0.14 },
  'deepseek-v4-1-flash-1017': { input: 0.3, output: 1.2, cacheRead: 0.007 },
  'mistral-medium-3-5': { input: 0.4, output: 2.0, cacheRead: 0.04 },
  'mistral-large-2512': { input: 0.5, output: 1.5, cacheRead: 0.05 },
  'labs-leanstral-1-5': { input: 0.2, output: 0.2, cacheRead: 0.02 },
};

const MODELS_TTL_MS = 5 * 60 * 1000;
const BUDGET_TTL_MS = 60 * 1000;

let modelCache = { at: 0, base: '', data: [] };
let budgetCache = { at: 0, key: '', data: null };

export const PRICE_TABLE = PRICES;

export function priceFor(modelId, models) {
  const list = models?.length ? models : modelCache.data;
  const m = list.find((x) => x?.id === modelId);
  const names = [m?.billing_model_name, ...(Array.isArray(m?.aliases) ? m.aliases : []), modelId]
    .filter((x) => typeof x === 'string' && x);
  for (const n of names) {
    if (PRICES[n]) return PRICES[n];
  }
  return null;
}

export function costOf(modelId, usage, models) {
  if (!usage) return 0;
  const p = priceFor(modelId, models);
  if (!p) return 0;
  const prompt = Number(usage.prompt_tokens) || 0;
  const cached = Number(usage.prompt_tokens_details?.cached_tokens) || 0;
  const completion = Number(usage.completion_tokens) || 0;
  const fresh = Math.max(0, prompt - cached);
  const usd = (fresh * p.input + cached * p.cacheRead + completion * p.output) / 1_000_000;
  return Math.round(usd * 1e6) / 1e6;
}

export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}

// ---- 思考字段归一化（对齐参考项目 magpie-mistral-code 的 mistralBody） ----
// api.mistral.ai 对 chat message 做严格校验：出现它不认识的字段就整单 422
// extra_forbidden。多数客户端会把上一轮 assistant 的思考放在 reasoning_content /
// reasoning / reasoning_details 里，Mistral 只接受把它作为 content 里的
// {type:"thinking"} 类型片段。这里在转发前做同样的搬移；没有这些字段时
// 原样返回原始字符串（字节级透传）。
const THINKING_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_details'];

function thinkingText(m) {
  for (const f of THINKING_FIELDS.slice(0, 2)) {
    const v = m[f];
    if (typeof v === 'string' && v !== '') return v;
  }
  const details = m.reasoning_details;
  if (!Array.isArray(details)) return '';
  let out = '';
  for (const d of details) {
    if (!d || typeof d !== 'object') continue;
    if (typeof d.text === 'string' && d.text !== '') out += d.text;
    else if (typeof d.summary === 'string') out += d.summary;
  }
  return out;
}

function asMistralMessage(m) {
  if (!THINKING_FIELDS.some((f) => f in m)) return false;
  const think = thinkingText(m);
  for (const f of THINKING_FIELDS) delete m[f];
  if (think === '' || m.role !== 'assistant' || m.prefix === true) return true;
  const part = { type: 'thinking', thinking: [{ type: 'text', text: think }] };
  const c = m.content;
  if (typeof c === 'string') m.content = c === '' ? [part] : [part, { type: 'text', text: c }];
  else if (Array.isArray(c)) m.content = [part, ...c];
  else m.content = [part];
  return true;
}

export function mistralBody(raw) {
  if (typeof raw !== 'string' || !raw.includes('reasoning')) return raw;
  let q;
  try {
    q = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!q || typeof q !== 'object' || !Array.isArray(q.messages)) return raw;
  let changed = false;
  for (const m of q.messages) {
    if (m && typeof m === 'object' && asMistralMessage(m)) changed = true;
  }
  return changed ? JSON.stringify(q) : raw;
}

export function upstreamUrl(cfg, suffix = '') {
  return `${String(cfg.upstream.baseUrl).replace(/\/+$/, '')}${suffix}`;
}

// ---- 出站计费池 ----
// Mistral 依据请求体 metadata.call_source 区分计费池：官方 Vibe Code / Studio
// 等客户端带 call_source=vibe_code，记入 vibe_budget；不带则记入 api_budget。
// 网关默认不加该字段（沿用旧行为）；开关打开时注入，并保留客户端已有的 metadata。
export const CALL_SOURCE_VIBE = 'vibe_code';

export function applyCallSource(raw, callSource = CALL_SOURCE_VIBE) {
  if (!callSource) return raw;
  let q;
  try {
    q = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!q || typeof q !== 'object' || Array.isArray(q)) return raw;
  const meta = q.metadata && typeof q.metadata === 'object' && !Array.isArray(q.metadata)
    ? { ...q.metadata }
    : {};
  if (meta.call_source === callSource) return raw;
  meta.call_source = callSource;
  q.metadata = meta;
  return JSON.stringify(q);
}

export async function upstreamFetch(cfg, account, suffix, { method = 'GET', body, signal, headers = {} } = {}) {
  const url = upstreamUrl(cfg, suffix);
  const timeout = AbortSignal.timeout(Number(cfg.upstream.timeoutMs) || 300000);
  const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${account.key}`,
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    signal: composed,
  });
  return res;
}

export async function fetchModels(cfg, account, { force = false } = {}) {
  const base = cfg.upstream.baseUrl;
  if (!force && modelCache.data.length && modelCache.base === base
      && Date.now() - modelCache.at < MODELS_TTL_MS) {
    return modelCache.data;
  }
  const res = await upstreamFetch(cfg, account, '/models', { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`模型列表读取失败（HTTP ${res.status}）：${text.slice(0, 300)}`);
  }
  const json = await res.json();
  const data = Array.isArray(json?.data) ? json.data : [];
  modelCache = { at: Date.now(), base, data };
  return data;
}

export function cachedModels() {
  return modelCache.data;
}

export function chatModels(models) {
  return (models || []).filter((m) => m?.capabilities?.completion_chat !== false);
}

export async function fetchBudget(cfg, account, { force = false } = {}) {
  const key = account?.id || account?.key || '';
  if (!force && budgetCache.data && budgetCache.key === key
      && Date.now() - budgetCache.at < BUDGET_TTL_MS) {
    return budgetCache.data;
  }
  const [budgetRes, subRes] = await Promise.allSettled([
    upstreamFetch(cfg, account, '/billing/budget'),
    upstreamFetch(cfg, account, '/billing/subscription'),
  ]);
  const out = { at: new Date().toISOString(), budget: null, subscription: null, error: null };
  if (budgetRes.status === 'fulfilled' && budgetRes.value.ok) {
    out.budget = await budgetRes.value.json().catch(() => null);
  } else if (budgetRes.status === 'fulfilled') {
    out.error = `budget HTTP ${budgetRes.value.status}`;
  } else {
    out.error = budgetRes.reason?.message || 'budget 请求失败';
  }
  if (subRes.status === 'fulfilled' && subRes.value.ok) {
    out.subscription = await subRes.value.json().catch(() => null);
  }
  budgetCache = { at: Date.now(), key, data: out };
  return out;
}

export function invalidateCaches() {
  modelCache = { at: 0, base: '', data: [] };
  budgetCache = { at: 0, key: '', data: null };
}

// 可选出站代理：Node 内置 fetch 不读 HTTP(S)_PROXY，需要 undici 的 ProxyAgent。
// 未安装 undici 时保持直连（与未配置时行为一致）。
export async function initOutboundProxy(cfg) {
  const explicit = String(cfg.upstream.outboundProxy || '').trim();
  if (/^(off|none|direct)$/i.test(explicit)) {
    console.log('[代理] 已配置为直连。');
    return;
  }
  const env = process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy
    || process.env.ALL_PROXY || process.env.all_proxy;
  const proxy = explicit || String(env || '').trim();
  if (!proxy) {
    console.log('[代理] 未配置出站代理，直连。');
    return;
  }
  if (/^socks/i.test(proxy)) {
    console.warn(`[代理] 不支持 SOCKS（${proxy}），请改用 HTTP 代理或设为 "off"。`);
    return;
  }
  try {
    const { ProxyAgent, setGlobalDispatcher } = await import('undici');
    setGlobalDispatcher(new ProxyAgent(proxy));
    console.log(`[代理] 出站请求经 ${proxy}`);
  } catch (e) {
    console.warn(`[代理] 启用失败，回退直连：${e.message}（如需代理请 npm i undici）`);
  }
}
