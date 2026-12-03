/* Mistral Vibe 分发控制台 —— 前端逻辑（无框架） */
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

let S = null;
let currentTab = 'overview';
let toastTimer = null;
let logPage = 1;
const LOG_PAGE_SIZE = 20;
let logTotalPages = 1;
let logTotal = 0;

/* ---------------- 主题切换（light / night / auto） ---------------- */

const THEME_KEY = 'mvs_theme';
const VALID_THEMES = new Set(['light', 'night', 'auto']);
const lightSchemeQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;

function getThemeMode() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (VALID_THEMES.has(saved)) return saved;
  } catch { /* ignore */ }
  return 'auto';
}

function resolveTheme(mode) {
  if (mode === 'auto') return lightSchemeQuery?.matches ? 'light' : 'night';
  return mode === 'light' ? 'light' : 'night';
}

function applyTheme(mode, persist = false) {
  const next = VALID_THEMES.has(mode) ? mode : 'auto';
  if (persist) {
    try { localStorage.setItem(THEME_KEY, next); } catch { /* ignore */ }
  }
  document.documentElement.dataset.themeMode = next;
  document.documentElement.dataset.theme = resolveTheme(next);
  $$('#themeSwitch button[data-theme-mode]').forEach((btn) => {
    const active = btn.dataset.themeMode === next;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

$('#themeSwitch')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-theme-mode]');
  if (!btn) return;
  applyTheme(btn.dataset.themeMode, true);
});

lightSchemeQuery?.addEventListener('change', () => {
  if (getThemeMode() === 'auto') applyTheme('auto', false);
});

applyTheme(getThemeMode(), false);

/* ---------------- 基础工具 ---------------- */

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function fmtNum(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e4) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtUsd(n) {
  const v = Number(n) || 0;
  if (v === 0) return '$0';
  if (v < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (x) => String(x).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function patternMatch(list, model) {
  return (list || []).some((p) => (p === '*' ? true
    : p.endsWith('*') ? String(model).startsWith(p.slice(0, -1))
      : p === model));
}

function sortedModels() {
  const models = [...(S?.models || [])];
  models.sort((a, b) => {
    const aChat = a?.capabilities?.completion_chat !== false ? 0 : 1;
    const bChat = b?.capabilities?.completion_chat !== false ? 0 : 1;
    if (aChat !== bChat) return aChat - bChat;
    return String(a.id).localeCompare(String(b.id));
  });
  return models;
}

function toast(msg, kind = 'ok') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 2600);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON */ }
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('已复制');
  }
}

/* ---------------- 登录 ---------------- */

function showLogin() {
  $('#login').classList.remove('hidden');
  $('#app').classList.add('hidden');
  setTimeout(() => $('#password').focus(), 50);
}

function showApp() {
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
}

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const password = $('#password').value;
  $('#loginError').textContent = '';
  try {
    await api('/api/login', { method: 'POST', body: JSON.stringify({ password }) });
    $('#password').value = '';
    showApp();
    await loadState();
  } catch (err) {
    $('#loginError').textContent = err.message;
  }
});

$('#logoutBtn').addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
  S = null;
  showLogin();
});

$('#refreshBtn').addEventListener('click', () => loadState(true, true));

$('#driftGoSettings')?.addEventListener('click', () => {
  $('#tabs button[data-tab="settings"]')?.click();
});

$('#driftResetBtn')?.addEventListener('click', async () => {
  try {
    await api('/api/budget?force=1&resetDrift=1');
    await loadState();
    toast('已重置基线，继续监测');
  } catch (err) { toast(err.message, 'err'); }
});

/* ---------------- 标签页 ---------------- */

$('#tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-tab]');
  if (!btn) return;
  currentTab = btn.dataset.tab;
  $$('#tabs button').forEach((b) => b.classList.toggle('active', b === btn));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${currentTab}`));
  if (currentTab === 'logs') loadLogs();
});

/* ---------------- 模型白名单选择器 ---------------- */

function createModelPicker(root, { scope = 'global', tall = false } = {}) {
  const selected = new Set();
  let query = '';
  let filter = 'all';

  root.innerHTML = `
    <div class="mp-summary">
      <div class="mp-status"></div>
      <div class="mp-summary-actions">
        <button type="button" class="mini" data-mp="select-visible">全选当前</button>
        <button type="button" class="mini" data-mp="clear">清空</button>
        <button type="button" class="mini" data-mp="reload">刷新模型</button>
      </div>
    </div>
    <div class="mp-chips hidden"></div>
    <div class="mp-toolbar">
      <input type="search" class="mp-search" placeholder="搜索模型 ID 或计费名…">
      <div class="mp-filters">
        <button type="button" class="mp-filter active" data-filter="all">全部</button>
        <button type="button" class="mp-filter" data-filter="chat">仅对话</button>
        <button type="button" class="mp-filter hidden" data-filter="global">全局允许</button>
        <button type="button" class="mp-filter" data-filter="selected">仅已选</button>
      </div>
    </div>
    <div class="mp-list${tall ? ' tall' : ''}"></div>
    <div class="mp-custom">
      <input type="text" class="mp-custom-input" placeholder="可选：添加通配规则（如 mistral-*），回车添加">
      <button type="button" class="mini" data-mp="add-custom">添加</button>
    </div>
  `;

  const statusEl = $('.mp-status', root);
  const chipsEl = $('.mp-chips', root);
  const searchEl = $('.mp-search', root);
  const filtersEl = $('.mp-filters', root);
  const globalFilterBtn = $('[data-filter="global"]', root);
  const listEl = $('.mp-list', root);
  const customInput = $('.mp-custom-input', root);
  const clearBtn = $('[data-mp="clear"]', root);

  function globalAllowlist() {
    return S?.config?.settings?.modelAllowlist || [];
  }

  function isBlockedByGlobal(id) {
    if (scope !== 'key') return false;
    const g = globalAllowlist();
    if (!g.length) return false;
    if (id.includes('*')) return false;
    return !patternMatch(g, id);
  }

  function buildEntries() {
    const models = sortedModels();
    const known = new Set(models.map((m) => m.id));
    const custom = [...selected]
      .filter((id) => !known.has(id))
      .map((id) => ({ id, custom: true, isWildcard: id.includes('*') }));
    return [...custom, ...models];
  }

  function visibleEntries() {
    const q = query.trim().toLowerCase();
    const g = globalAllowlist();
    return buildEntries().filter((m) => {
      if (filter === 'chat' && !m.custom && m.capabilities?.completion_chat === false) return false;
      if (filter === 'selected' && !selected.has(m.id)) return false;
      if (filter === 'global' && scope === 'key' && g.length && !m.custom && !patternMatch(g, m.id)) return false;
      if (q) {
        const hay = `${m.id} ${m.billing_model_name || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function render() {
    const g = globalAllowlist();
    const showGlobalFilter = scope === 'key' && g.length > 0;
    globalFilterBtn.classList.toggle('hidden', !showGlobalFilter);
    if (!showGlobalFilter && filter === 'global') filter = 'all';

    $$('.mp-filter', filtersEl).forEach((b) => b.classList.toggle('active', b.dataset.filter === filter));

    const count = selected.size;
    clearBtn.disabled = count === 0;
    if (count === 0) {
      if (scope === 'key' && g.length > 0) {
        statusEl.innerHTML = `未勾选 <span class="dim">（不额外限制，跟随全局白名单：${g.length} 条规则）</span>`;
      } else {
        statusEl.innerHTML = '未勾选 <span class="dim">（不限制，允许全部模型）</span>';
      }
    } else {
      const blockedCount = [...selected].filter((id) => isBlockedByGlobal(id)).length;
      const warn = blockedCount ? ` · <span style="color:var(--orange)">${blockedCount} 个被全局白名单拦截</span>` : '';
      statusEl.innerHTML = `已选 <strong>${count}</strong> 个模型${warn}`;
    }

    if (count > 0) {
      chipsEl.classList.remove('hidden');
      chipsEl.innerHTML = [...selected].map((id) => {
        const blocked = isBlockedByGlobal(id);
        return `<span class="mp-chip${blocked ? ' blocked' : ''}" title="${esc(blocked ? '该模型当前未在全局白名单中放行' : id)}">${esc(id)}<button type="button" data-remove="${esc(id)}" aria-label="移除">×</button></span>`;
      }).join('');
    } else {
      chipsEl.classList.add('hidden');
      chipsEl.innerHTML = '';
    }

    const items = visibleEntries();
    if (!items.length) {
      const totalModels = (S?.models || []).length;
      listEl.innerHTML = totalModels
        ? '<div class="mp-empty">没有匹配的模型，可调整搜索词或筛选条件</div>'
        : '<div class="mp-empty">暂未获取到上游模型列表，请点击上方「刷新模型」</div>';
      return;
    }

    listEl.innerHTML = items.map((m) => {
      const checked = selected.has(m.id);
      const blocked = isBlockedByGlobal(m.id);
      const caps = m.capabilities || {};
      const tags = [];
      if (m.custom) {
        tags.push(`<span class="mp-tag warn">${m.isWildcard ? '通配规则' : '列表外'}</span>`);
      } else {
        if (m.max_context_length) tags.push(`<span class="mp-tag">${fmtNum(m.max_context_length)}</span>`);
        if (caps.completion_chat !== false) tags.push('<span class="mp-tag chat">chat</span>');
        else tags.push('<span class="mp-tag">非对话</span>');
        if (caps.reasoning) tags.push('<span class="mp-tag reasoning">reasoning</span>');
        if (caps.vision) tags.push('<span class="mp-tag">vision</span>');
        if (blocked) tags.push('<span class="mp-tag warn">全局未放行</span>');
      }
      return `<label class="mp-item${checked ? ' checked' : ''}${blocked ? ' blocked' : ''}" title="${esc(m.billing_model_name ? `计费模型：${m.billing_model_name}` : m.id)}">
        <input type="checkbox" value="${esc(m.id)}"${checked ? ' checked' : ''}>
        <div class="mp-item-body">
          <span class="mp-item-id">${esc(m.id)}</span>
          <span class="mp-item-meta">${tags.join('')}</span>
        </div>
      </label>`;
    }).join('');
  }

  function addCustomRule() {
    const parts = customInput.value.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
    if (!parts.length) return;
    parts.forEach((p) => selected.add(p));
    customInput.value = '';
    render();
  }

  searchEl.addEventListener('input', () => {
    query = searchEl.value;
    render();
  });
  searchEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.preventDefault();
  });

  customInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addCustomRule();
    }
  });

  root.addEventListener('click', async (e) => {
    const rm = e.target.closest('button[data-remove]');
    if (rm) {
      selected.delete(rm.dataset.remove);
      render();
      return;
    }
    const fbtn = e.target.closest('button[data-filter]');
    if (fbtn) {
      filter = fbtn.dataset.filter;
      render();
      return;
    }
    const abtn = e.target.closest('button[data-mp]');
    if (!abtn) return;
    const act = abtn.dataset.mp;
    if (act === 'clear') {
      selected.clear();
      render();
    } else if (act === 'select-visible') {
      const items = visibleEntries();
      const allowed = scope === 'key' && globalAllowlist().length
        ? items.filter((m) => !isBlockedByGlobal(m.id))
        : items;
      (allowed.length ? allowed : items).forEach((m) => selected.add(m.id));
      render();
    } else if (act === 'add-custom') {
      addCustomRule();
    } else if (act === 'reload') {
      abtn.disabled = true;
      try {
        await reloadModelsQuiet();
      } finally {
        abtn.disabled = false;
      }
    }
  });

  listEl.addEventListener('change', (e) => {
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb) return;
    if (cb.checked) selected.add(cb.value);
    else selected.delete(cb.value);
    render();
  });

  return {
    setValue(list) {
      selected.clear();
      (list || []).forEach((x) => {
        const v = String(x).trim();
        if (v) selected.add(v);
      });
      render();
    },
    getValue() {
      return [...selected];
    },
    resetFilters() {
      query = '';
      filter = 'all';
      searchEl.value = '';
      customInput.value = '';
      render();
    },
    refresh() {
      render();
    },
  };
}

const settingsAllowlistPicker = createModelPicker($('#settingsAllowlistPicker'), { scope: 'global', tall: true });
const keyAddAllowlistPicker = createModelPicker($('#keyAddAllowlistPicker'), { scope: 'key' });
const keyEditAllowlistPicker = createModelPicker($('#keyEditAllowlistPicker'), { scope: 'key' });

/* ---------------- 状态加载与渲染 ---------------- */

async function loadState(force = false, notify = false) {
  try {
    const state = await api(`/api/state${force ? '?force=1' : ''}`);
    S = state;
    renderAll();
    if (notify) toast('数据已刷新');
  } catch (err) {
    if (/401/.test(err.message) || /未登录/.test(err.message)) showLogin();
    else toast(err.message, 'err');
  }
}

async function reloadModelsQuiet() {
  try {
    await api('/api/models?force=1');
    const state = await api('/api/state');
    if (S) {
      S.models = state.models;
      S.budget = state.budget;
    } else {
      S = state;
    }
    renderBudget();
    renderModels();
    toast('模型列表已刷新');
  } catch (err) {
    toast(err.message, 'err');
  }
}

function renderAll() {
  if (!S) return;
  renderHeader();
  renderBudget();
  renderOverview();
  renderAccounts();
  renderKeys();
  renderModels();
  renderSettings();
}

function normalizeBillingPool(v) {
  return v === 'api' ? 'api' : 'vibe';
}

let confirmedApiPool = false;

function renderHeader() {
  const accounts = S.config.accounts || [];
  const active = accounts.filter((a) => a.enabled).length;
  const poolLabel = normalizeBillingPool(S.config.settings?.billingPool) === 'vibe' ? '出站 Vibe 池' : '出站 API 池';
  $('#subtitle').textContent = `v${S.version} · ${active} 个上游账号 · ${S.config.keys.length} 个用户密钥 · ${S.config.strategy === 'least-used' ? '最少使用优先' : '轮询'} · ${poolLabel}`;
  const plan = S.budget?.subscription;
  const planName = plan?.plan || plan?.name || plan?.plan_name || (S.budget?.budget?.vibe_budget ? 'Vibe Code' : '—');
  $('#planBadge').textContent = planName;
}

function renderBudgetPool({ pool, usedEl, totalEl, barEl, badgeEl, metaEl, emptyText }) {
  const pct = Number(pool?.usage_percentage) || 0;
  const total = Number(pool?.initial_budget) || 0;
  const used = total * pct / 100;
  const remain = Math.max(0, total - used);

  usedEl.textContent = pool ? fmtUsd(used) : '—';
  totalEl.textContent = pool ? `/ ${fmtUsd(total)}` : '';
  barEl.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  barEl.classList.toggle('warn', pct >= 80);

  if (pool && pct >= 100) {
    badgeEl.textContent = '已用尽';
    badgeEl.className = 'pill err';
  } else if (pool && pct >= 80) {
    badgeEl.textContent = '即将用完';
    badgeEl.className = 'pill warn';
  } else {
    badgeEl.textContent = '';
    badgeEl.className = 'pill hidden';
  }

  if (pool) {
    const resetPart = pool.reset_at ? ` · ${fmtDate(pool.reset_at)} 重置` : '';
    metaEl.textContent = `已用 ${pct.toFixed(2)}% · 剩余 ${fmtUsd(remain)}${resetPart}`;
  } else {
    metaEl.textContent = emptyText;
  }
}

function renderBudget() {
  const b = S.budget?.budget;
  const vibe = b?.vibe_budget || null;
  const apiPool = b?.api_budget || (!vibe && b?.initial_budget !== undefined ? b : null);

  renderBudgetPool({
    pool: vibe,
    usedEl: $('#budgetUsed'),
    totalEl: $('#budgetTotal'),
    barEl: $('#budgetBar'),
    badgeEl: $('#vibeBudgetBadge'),
    metaEl: $('#budgetReset'),
    emptyText: S.budget?.error || '读取预算失败',
  });

  // API 池独立展示：第三方 harness / 网关请求记在这里，通常额度更小，需要重点关注。
  renderBudgetPool({
    pool: apiPool,
    usedEl: $('#apiBudgetUsed'),
    totalEl: $('#apiBudgetTotal'),
    barEl: $('#apiBudgetBar'),
    badgeEl: $('#apiBudgetBadge'),
    metaEl: $('#apiBudgetMeta'),
    emptyText: b ? '上游未返回 API 额度' : (S.budget?.error || '读取预算失败'),
  });

  const activePool = normalizeBillingPool(S.config.settings?.billingPool);
  $('#vibePoolActive')?.classList.toggle('hidden', activePool !== 'vibe');
  $('#apiPoolActive')?.classList.toggle('hidden', activePool !== 'api');

  const driftEl = $('#poolDriftAlert');
  const driftMsgEl = $('#poolDriftMsg');
  const drift = S.poolDrift;
  if (driftEl && driftMsgEl) {
    if (drift?.detected && activePool === 'vibe') {
      driftMsgEl.textContent = `检测到近期 ${drift.vibeReqs} 次 Vibe 出站请求实际扣减了 API 小池（+${fmtUsd(drift.deltaApi)}），而 Vibe 池余额未变化，metadata.call_source 规则可能已失效。`;
      driftEl.classList.remove('hidden');
    } else {
      driftEl.classList.add('hidden');
      driftMsgEl.textContent = '';
    }
  }

  const keys = Object.values(S.usage?.keys || {});
  const sum = keys.reduce((acc, item) => ({
    requests: acc.requests + (item.requests || 0),
    tokens: acc.tokens + (item.totalTokens || 0),
    cost: acc.cost + (item.costUsd || 0),
  }), { requests: 0, tokens: 0, cost: 0 });
  $('#monthRequests').textContent = fmtNum(sum.requests);
  $('#monthTokens').textContent = fmtNum(sum.tokens);
  $('#monthCost').textContent = fmtUsd(sum.cost);
}

function renderOverview() {
  const daily = S.usage?.daily || [];
  const today = daily[daily.length - 1] || {};
  $('#todayRequests').textContent = fmtNum(today.requests);
  $('#todayTokens').textContent = fmtNum(today.totalTokens);
  $('#todayCost').textContent = fmtUsd(today.costUsd);
  $('#activeKeys').textContent = S.config.keys.filter((k) => k.enabled).length;

  const base = `${location.origin}/v1`;
  $('#baseUrl').textContent = base;
  $('#defaultModel').textContent = S.config.settings.defaultModel || '—';
  const model = S.config.settings.defaultModel || 'mistral-vibe-cli-latest';
  $('#curlExample').textContent =
`curl ${base}/chat/completions \\
  -H "Authorization: Bearer mvk_你的密钥" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${model}","messages":[{"role":"user","content":"你好"}]}'`;

  renderChart(daily);
}

function renderChart(daily) {
  const el = $('#chart');
  const footEl = $('#chartFoot');
  const CHART_DAYS = 10;
  const recent = (daily || []).slice(-CHART_DAYS);
  if (!recent.length) {
    el.innerHTML = '<p class="dim small">暂无数据</p>';
    if (footEl) footEl.textContent = '';
    return;
  }
  const items = recent.map((d) => {
    const total = Number(d.requests) || 0;
    const vibe = d.poolRequests
      ? Math.max(0, Number(d.poolRequests.vibe) || 0)
      : Math.max(0, Number(d.pools?.vibe?.requests) || 0);
    const apiCount = d.poolRequests
      ? Math.max(0, Number(d.poolRequests.api) || 0)
      : Math.max(0, total - vibe);
    return { ...d, total, apiCount, vibe };
  });
  const max = Math.max(1, ...items.map((d) => d.total));
  el.innerHTML = items.map((d) => {
    const label = String(d.date || '').slice(5);
    const poolPart = d.total > 0 ? `（API ${d.apiCount} · Vibe ${d.vibe}）` : '';
    const tip = `${d.date}：${d.total} 次请求${poolPart} · ${fmtNum(d.totalTokens)} tokens · ${fmtUsd(d.costUsd)}`;
    let barHtml = '<div class="bar-empty"></div>';
    if (d.total > 0) {
      const h = Math.max(4, Math.round((d.total / max) * 100));
      const segs = [];
      if (d.vibe > 0) segs.push(`<div class="bar-seg vibe" style="flex:${d.vibe}"></div>`);
      if (d.apiCount > 0) segs.push(`<div class="bar-seg api" style="flex:${d.apiCount}"></div>`);
      barHtml = `<div class="bar-stack" style="height:${h}%">${segs.join('')}</div>`;
    }
    return `<div class="bar-wrap" title="${esc(tip)}">
      <div class="bar-val">${d.total > 0 ? fmtNum(d.total) : ''}</div>
      <div class="bar-track">${barHtml}</div>
      <div class="bar-label">${esc(label)}</div>
    </div>`;
  }).join('');

  if (footEl) {
    const sumTotal = items.reduce((acc, d) => acc + d.total, 0);
    const sumApi = items.reduce((acc, d) => acc + d.apiCount, 0);
    const sumVibe = items.reduce((acc, d) => acc + d.vibe, 0);
    const peak = Math.max(0, ...items.map((d) => d.total));
    footEl.innerHTML = `<span>近 ${recent.length} 天共 <strong>${fmtNum(sumTotal)}</strong> 次请求（API ${fmtNum(sumApi)} · Vibe ${fmtNum(sumVibe)}）</span><span>日峰值 ${fmtNum(peak)} 次</span>`;
  }
}

function renderAccounts() {
  const rows = (S.config.accounts || []).map((a) => {
    const u = a.usage || {};
    return `<tr>
      <td>${esc(a.name)}</td>
      <td class="mono">${esc(a.keyMasked)}</td>
      <td>${a.enabled ? '<span class="pill ok">启用</span>' : '<span class="pill off">停用</span>'}</td>
      <td class="num">${fmtNum(u.requests)}</td>
      <td class="num">${fmtUsd(u.costUsd)}</td>
      <td class="dim small">${esc(a.note || '—')}</td>
      <td><div class="row-actions">
        <button class="mini" data-action="account-test" data-id="${a.id}">测试</button>
        <button class="mini" data-action="account-toggle" data-id="${a.id}">${a.enabled ? '停用' : '启用'}</button>
        <button class="mini danger" data-action="account-delete" data-id="${a.id}">删除</button>
      </div></td>
    </tr>`;
  });
  $('#accountRows').innerHTML = rows.join('') || '<tr><td colspan="7" class="dim">尚未添加账号</td></tr>';
  $('#strategy').value = S.config.strategy || 'round-robin';
}

function renderKeys() {
  const globalAllow = S.config.settings?.modelAllowlist || [];
  const rows = (S.config.keys || []).map((k) => {
    const u = k.usage || {};
    const allow = k.modelAllowlist || [];
    const quota = Number(k.quotaUsd) || 0;
    const used = Number(u.costUsd) || 0;
    const quotaText = quota > 0 ? `${fmtUsd(used)} / ${fmtUsd(quota)}` : '不限';
    const quotaClass = quota > 0 && used >= quota ? 'pill err' : 'pill ok';
    const expired = k.expiresAt && Date.now() > new Date(k.expiresAt).getTime();
    const status = !k.enabled ? '<span class="pill off">停用</span>'
      : expired ? '<span class="pill err">过期</span>'
        : '<span class="pill ok">正常</span>';
    const allowCell = allow.length
      ? `<button type="button" class="allowlist-btn" data-action="key-edit" data-id="${k.id}" title="${esc(allow.join('\n'))}">
          <span class="allowlist-preview">${esc(allow[0])}</span>${allow.length > 1 ? `<span>+${allow.length - 1}</span>` : ''}
        </button>`
      : `<button type="button" class="allowlist-btn all" data-action="key-edit" data-id="${k.id}" title="${esc(globalAllow.length ? `跟随全局白名单：\n${globalAllow.join('\n')}` : '未限制，允许全部模型（点击配置）')}">
          ${globalAllow.length ? `跟随全局 (${globalAllow.length})` : '全部'}
        </button>`;
    const maxConc = Number(k.maxConcurrency) || 0;
    const inFlight = Number(k.inFlight) || 0;
    const concCell = maxConc > 0
      ? `<span class="pill ${inFlight >= maxConc ? 'warn' : 'ok'}" title="当前进行中 ${inFlight} / 上限 ${maxConc}">${inFlight > 0 ? `${inFlight} / ` : ''}${maxConc}</span>`
      : (inFlight > 0 ? `<span class="dim small">${inFlight} / 不限</span>` : '<span class="dim">不限</span>');
    return `<tr>
      <td>${esc(k.name)}</td>
      <td class="mono" title="${esc(k.key)}">${esc(k.key.slice(0, 12))}…${esc(k.key.slice(-4))}
        <button class="mini" data-action="key-copy" data-key="${esc(k.key)}">复制</button></td>
      <td>${allowCell}</td>
      <td><span class="${quotaClass}">${quotaText}</span></td>
      <td>${concCell}</td>
      <td class="num">${fmtUsd(used)}</td>
      <td class="num">${fmtNum(u.requests)}</td>
      <td class="dim small">${fmtTime(u.lastUsed)}</td>
      <td>${status}<div class="dim small">${k.expiresAt ? `至 ${fmtDate(k.expiresAt)}` : ''}</div></td>
      <td><div class="row-actions">
        <button class="mini" data-action="key-edit" data-id="${k.id}">编辑</button>
        <button class="mini" data-action="key-toggle" data-id="${k.id}">${k.enabled ? '停用' : '启用'}</button>
        <button class="mini" data-action="key-reset" data-id="${k.id}">重置用量</button>
        <button class="mini danger" data-action="key-delete" data-id="${k.id}">删除</button>
      </div></td>
    </tr>`;
  });
  $('#keyRows').innerHTML = rows.join('') || '<tr><td colspan="10" class="dim">尚未创建用户密钥</td></tr>';
}

function renderModels() {
  const models = sortedModels();
  const rows = models.map((m) => {
    const caps = m.capabilities || {};
    const tags = [
      caps.completion_chat !== false ? 'chat' : null,
      caps.function_calling ? 'tools' : null,
      caps.vision ? 'vision' : null,
      caps.reasoning ? 'reasoning' : null,
    ].filter(Boolean).map((t) => `<span class="pill ok">${t}</span>`).join(' ');
    return `<tr>
      <td class="mono">${esc(m.id)}</td>
      <td class="num">${m.max_context_length ? fmtNum(m.max_context_length) : '—'}</td>
      <td class="mono dim">${esc(m.billing_model_name || '—')}</td>
      <td>${tags || '<span class="dim">—</span>'}</td>
    </tr>`;
  });
  $('#modelRows').innerHTML = rows.join('') || '<tr><td colspan="4" class="dim">暂无模型数据</td></tr>';
  $('#modelIdList').innerHTML = models.map((m) => `<option value="${esc(m.id)}"></option>`).join('');
  settingsAllowlistPicker.refresh();
  keyAddAllowlistPicker.refresh();
  keyEditAllowlistPicker.refresh();
}

function syncBillingPoolUI(value) {
  const pool = normalizeBillingPool(value);
  $$('#settingsForm input[name="billingPool"]').forEach((input) => {
    const checked = input.value === pool;
    input.checked = checked;
    input.closest('.pool-option')?.classList.toggle('selected', checked);
  });
}

function confirmSwitchToApiPool() {
  const dlg = $('#poolConfirmDialog');
  const okBtn = $('#poolConfirmOk');
  const cancelBtn = $('#poolConfirmCancel');
  if (!dlg || !okBtn || !cancelBtn) return Promise.resolve(true);

  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      dlg.removeEventListener('cancel', onCancel);
      if (dlg.open) dlg.close();
      resolve(result);
    };
    const onOk = () => done(true);
    const onCancel = (e) => {
      if (e?.type === 'cancel') e.preventDefault();
      done(false);
    };
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    dlg.addEventListener('cancel', onCancel);
    dlg.showModal();
  });
}

function renderSettings() {
  const f = $('#settingsForm');
  const s = S.config.settings || {};
  const up = S.config.upstream || {};
  const pool = normalizeBillingPool(s.billingPool);
  confirmedApiPool = pool === 'api';
  f.defaultModel.value = s.defaultModel || '';
  syncBillingPoolUI(pool);
  f.rateLimitPerMin.value = s.rateLimitPerMin || 0;
  f.maxLogs.value = s.maxLogs || 500;
  f.timeoutMs.value = up.timeoutMs || 300000;
  f.upstreamMaxConcurrency.value = Number(s.upstreamMaxConcurrency) || 0;
  f.upstreamQueueTimeoutMs.value = s.upstreamQueueTimeoutMs ?? 10000;
  f.outboundProxy.value = up.outboundProxy || '';
  settingsAllowlistPicker.setValue(s.modelAllowlist || []);
}

/* ---------------- 账号操作 ---------------- */

$('#accountForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({
        action: 'add',
        name: f.elements.name.value.trim(),
        key: f.key.value.trim(),
        note: f.note.value.trim(),
      }),
    });
    f.reset();
    toast('账号已添加');
    await loadState();
  } catch (err) { toast(err.message, 'err'); }
});

$('#strategy').addEventListener('change', async (e) => {
  try {
    await api('/api/settings', { method: 'POST', body: JSON.stringify({ strategy: e.target.value }) });
    toast('调度策略已更新');
    await loadState();
  } catch (err) { toast(err.message, 'err'); }
});

/* ---------------- 密钥操作 ---------------- */

$('#keyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    const r = await api('/api/keys', {
      method: 'POST',
      body: JSON.stringify({
        action: 'add',
        name: f.elements.name.value.trim(),
        quotaUsd: Number(f.quotaUsd.value) || 0,
        maxConcurrency: Math.max(0, Math.floor(Number(f.maxConcurrency.value) || 0)),
        expiresAt: f.expiresAt.value || null,
        modelAllowlist: keyAddAllowlistPicker.getValue(),
      }),
    });
    f.reset();
    keyAddAllowlistPicker.setValue([]);
    keyAddAllowlistPicker.resetFilters();
    toast(`已生成密钥：${r.key}`);
    await copyText(r.key);
    await loadState();
  } catch (err) { toast(err.message, 'err'); }
});

/* ---------------- 编辑密钥弹窗 ---------------- */

$('#keyEditCancel').addEventListener('click', () => $('#keyDialog').close());

$('#keyEditForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const id = f.dataset.id;
  try {
    await api('/api/keys', {
      method: 'POST',
      body: JSON.stringify({
        action: 'update',
        id,
        name: f.elements.name.value.trim(),
        quotaUsd: Number(f.quotaUsd.value) || 0,
        maxConcurrency: Math.max(0, Math.floor(Number(f.maxConcurrency.value) || 0)),
        expiresAt: f.expiresAt.value || null,
        modelAllowlist: keyEditAllowlistPicker.getValue(),
        enabled: f.elements.enabled.checked,
      }),
    });
    $('#keyDialog').close();
    toast('密钥已更新');
    await loadState();
  } catch (err) {
    toast(err.message, 'err');
  }
});

/* ---------------- 设置 ---------------- */

$('#settingsForm').addEventListener('change', async (e) => {
  if (!e.target.matches('input[name="billingPool"]')) return;
  if (e.target.value === 'api') {
    if (!confirmedApiPool) {
      const ok = await confirmSwitchToApiPool();
      if (!ok) {
        syncBillingPoolUI('vibe');
        return;
      }
      confirmedApiPool = true;
    }
    syncBillingPoolUI('api');
  } else {
    confirmedApiPool = false;
    syncBillingPoolUI('vibe');
  }
});

$('#settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const allow = settingsAllowlistPicker.getValue();
  const billingPool = f.querySelector('input[name="billingPool"]:checked')?.value === 'api' ? 'api' : 'vibe';
  if (billingPool === 'api' && !confirmedApiPool) {
    const ok = await confirmSwitchToApiPool();
    if (!ok) {
      syncBillingPoolUI('vibe');
      return;
    }
    confirmedApiPool = true;
  }
  const rawQueueTimeout = f.upstreamQueueTimeoutMs.value.trim();
  const upstreamQueueTimeoutMs = rawQueueTimeout === ''
    ? 10000
    : Math.max(0, Math.min(120000, Math.floor(Number(rawQueueTimeout) || 0)));
  try {
    await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        settings: {
          defaultModel: f.defaultModel.value.trim(),
          billingPool,
          rateLimitPerMin: Number(f.rateLimitPerMin.value) || 0,
          maxLogs: Number(f.maxLogs.value) || 500,
          upstreamMaxConcurrency: Math.max(0, Math.min(1000, Math.floor(Number(f.upstreamMaxConcurrency.value) || 0))),
          upstreamQueueTimeoutMs,
          modelAllowlist: allow,
        },
        upstream: {
          timeoutMs: Number(f.timeoutMs.value) || 300000,
          outboundProxy: f.outboundProxy.value.trim(),
        },
      }),
    });
    toast('设置已保存');
    await loadState();
  } catch (err) { toast(err.message, 'err'); }
});

$('#passwordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api('/api/password', {
      method: 'POST',
      body: JSON.stringify({ current: f.current.value, next: f.next.value }),
    });
    f.reset();
    toast('密码已修改');
  } catch (err) { toast(err.message, 'err'); }
});

/* ---------------- 日志 ---------------- */

function renderPoolBadge(pool) {
  if (pool === 'vibe') return '<span class="pill vibe">Vibe</span>';
  if (pool === 'api') return '<span class="pill api">API</span>';
  return '<span class="dim" title="历史记录未标记出站池">—</span>';
}

function buildPageRange(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const pages = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) pages.push('…');
  for (let p = start; p <= end; p += 1) pages.push(p);
  if (end < total - 1) pages.push('…');
  pages.push(total);
  return pages;
}

function renderLogPager() {
  const el = $('#logPager');
  if (!el) return;
  if (logTotal === 0) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  el.classList.remove('hidden');
  const range = buildPageRange(logPage, logTotalPages);
  const nums = range.map((p) => (
    p === '…'
      ? '<span class="pager-ellipsis">…</span>'
      : `<button type="button" class="pager-btn${p === logPage ? ' active' : ''}" data-page="${p}"${p === logPage ? ' aria-current="page"' : ''}>${p}</button>`
  )).join('');
  el.innerHTML = `
    <span class="pager-info">共 ${logTotal} 条 · 第 ${logPage} / ${logTotalPages} 页（每页 ${LOG_PAGE_SIZE} 条）</span>
    <div class="pager-btns">
      <button type="button" class="pager-btn" data-page="${Math.max(1, logPage - 1)}"${logPage <= 1 ? ' disabled' : ''}>上一页</button>
      ${nums}
      <button type="button" class="pager-btn" data-page="${Math.min(logTotalPages, logPage + 1)}"${logPage >= logTotalPages ? ' disabled' : ''}>下一页</button>
    </div>
  `;
}

async function loadLogs(page = logPage) {
  const target = Math.max(1, Number(page) || 1);
  try {
    const data = await api(`/api/logs?page=${target}&pageSize=${LOG_PAGE_SIZE}`);
    const logs = data.logs || [];
    logTotal = Number(data.total ?? logs.length) || 0;
    logTotalPages = Math.max(1, Number(data.totalPages) || Math.ceil(logTotal / LOG_PAGE_SIZE) || 1);
    logPage = Math.max(1, Math.min(logTotalPages, Number(data.page) || target));
    const rows = logs.map((l) => {
      const statusClass = l.status >= 200 && l.status < 300 ? 'ok' : l.status === 429 ? 'warn' : 'err';
      return `<tr>
        <td class="dim small">${fmtTime(l.t)}</td>
        <td>${esc(l.keyName || '（后台测试）')}</td>
        <td class="mono">${esc(l.model || '—')}</td>
        <td>${renderPoolBadge(l.billingPool)}</td>
        <td><span class="pill ${statusClass}">${l.status}</span></td>
        <td class="num">${fmtNum(l.ms)}ms</td>
        <td class="num">${fmtNum(l.promptTokens)}</td>
        <td class="num">${fmtNum(l.completionTokens)}</td>
        <td class="num">${fmtUsd(l.costUsd)}</td>
        <td>${l.stream ? '是' : '否'}</td>
      </tr>`;
    });
    $('#logRows').innerHTML = rows.join('') || '<tr><td colspan="10" class="dim">暂无日志</td></tr>';
    renderLogPager();
  } catch (err) { toast(err.message, 'err'); }
}

$('#logPager')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-page]');
  if (!btn || btn.disabled) return;
  loadLogs(Number(btn.dataset.page));
});

$('#reloadLogs').addEventListener('click', () => loadLogs(1));

$('#reloadModels').addEventListener('click', reloadModelsQuiet);

/* ---------------- 表格按钮事件 ---------------- */

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const { action, id } = btn.dataset;
  const key = btn.dataset.key;
  btn.disabled = true;
  try {
    if (action === 'account-test') {
      const r = await api('/api/accounts', { method: 'POST', body: JSON.stringify({ action: 'test', id }) });
      toast(r.ok ? `连通正常 · ${r.models} 个模型 · ${r.ms}ms` : `失败：${r.error || r.status}`, r.ok ? 'ok' : 'err');
    } else if (action === 'account-toggle') {
      const acc = S.config.accounts.find((a) => a.id === id);
      await api('/api/accounts', { method: 'POST', body: JSON.stringify({ action: 'update', id, enabled: !acc.enabled }) });
      await loadState();
    } else if (action === 'account-delete') {
      if (!confirm('确定删除该上游账号？')) return;
      await api('/api/accounts', { method: 'POST', body: JSON.stringify({ action: 'delete', id }) });
      toast('已删除');
      await loadState();
    } else if (action === 'key-copy') {
      await copyText(key);
    } else if (action === 'key-edit') {
      const k = S.config.keys.find((x) => x.id === id);
      const f = $('#keyEditForm');
      f.dataset.id = id;
      f.elements.name.value = k.name;
      f.quotaUsd.value = k.quotaUsd || 0;
      f.maxConcurrency.value = Number(k.maxConcurrency) || 0;
      f.expiresAt.value = k.expiresAt ? String(k.expiresAt).slice(0, 10) : '';
      keyEditAllowlistPicker.resetFilters();
      keyEditAllowlistPicker.setValue(k.modelAllowlist || []);
      f.elements.enabled.checked = !!k.enabled;
      $('#keyDialog').showModal();
    } else if (action === 'key-toggle') {
      const k = S.config.keys.find((x) => x.id === id);
      await api('/api/keys', { method: 'POST', body: JSON.stringify({ action: 'update', id, enabled: !k.enabled }) });
      await loadState();
    } else if (action === 'key-reset') {
      if (!confirm('确定重置该用户本月用量？')) return;
      await api('/api/keys', { method: 'POST', body: JSON.stringify({ action: 'reset', id }) });
      toast('已重置');
      await loadState();
    } else if (action === 'key-delete') {
      if (!confirm('确定删除该用户密钥？删除后该用户将无法调用。')) return;
      await api('/api/keys', { method: 'POST', body: JSON.stringify({ action: 'delete', id }) });
      toast('已删除');
      await loadState();
    }
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
  }
});

/* ---------------- 复制按钮 ---------------- */

document.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-copy]');
  if (!btn) return;
  const el = document.getElementById(btn.dataset.copy);
  if (el) copyText(el.textContent);
});

/* ---------------- 启动与轮询 ---------------- */

(async function boot() {
  try {
    const me = await api('/api/me');
    if (me.authed) {
      showApp();
      await loadState();
    } else {
      showLogin();
    }
  } catch {
    showLogin();
  }
})();

setInterval(() => {
  if (!S || document.visibilityState !== 'visible') return;
  if (currentTab === 'overview') loadState();
  if (currentTab === 'logs' && logPage === 1) loadLogs(1);
}, 30000);
