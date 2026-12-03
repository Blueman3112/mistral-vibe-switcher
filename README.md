# Mistral Vibe 分发网关（mistral-vibe-switcher）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%E2%89%A5%2020.3-green)
![Docker](https://img.shields.io/badge/docker-ready-2496ED)

直连模式下**零运行时依赖**的 Node.js 服务（仅用 Node ≥ 20.3 内置模块，推荐 Node 22），将 Mistral **Vibe Code 订阅**包装成 OpenAI Chat Completions 兼容 API，附带多用户密钥、双额度池监控、并发与短排队控制、用量统计和网页控制台。

> ⚠️ **关于默认 Vibe 出站池的重要说明**：默认走 Vibe 大池功能基于向请求体注入未公开字段 `metadata.call_source: "vibe_code"` 实现，后续 Mistral 官方若调整规则可能随时失效：
> - **硬拒绝**：上游返回 `422` / `403` 时请求会直接报错中断（不会自动降级到小池），需在控制台「设置」中手动切换至 `API usage` 池；
> - **静默失效**：上游若忽略该字段但仍返回 `200`，实际流量会落入 `api_budget` 小池；此时设置、状态图标、柱状图与请求日志仍按网关侧配置记为 `Vibe`（非上游扣费回执）。网关已内置**静默失效告警**：持续比对上游 `/v1/billing/budget` 余额变化，一旦检测到 Vibe 出站请求实际扣减了 API 小池而 Vibe 池未变，会在顶部预算卡主动弹出告警。
>
> 💡 **推荐使用方式**：建议搭配 **magpie** 食用（链路：`本项目 → magpie → Claude Code / DeepSeek Harness 等 Agent`），由 magpie 负责协议转换（如 Anthropic Messages ↔ OpenAI Chat Completions）与模型路由，实测可顺畅接入 Claude Code、DeepSeek Harness 等工具。
>
> 非官方项目，与 Mistral AI 无隶属关系。将个人订阅分发给多人或修改客户端标识可能违反 Mistral 服务条款，请自行评估并承担风险。
>
> **测试范围说明**：作者目前仅在**单个上游账号且为教育优惠 $5.99/月 订阅账号**环境下完成实测；多上游账号 / 多上游 Key 的轮询与故障转移逻辑虽已实现，但**未经实测，不保证实际效果**。

## 核心特性

- 🌐 **OpenAI 兼容接口**：`/v1/chat/completions`、`/v1/embeddings`、`/v1/fim/completions`、`/v1/models`，支持 SSE 流式字节透传并从末尾 chunk 读取 `usage` 计费
- 💳 **双额度池监控 & 出站池切换**：并列展示 `vibe_budget` 与 `api_budget` 月度额度（≥80% 预警）；顶部预算卡实时标示当前出站池状态图标（Vibe 池为顺色图标，API 小池为柔和警醒色图标）；**默认使用 Vibe & Studio 大池**（注入 `metadata.call_source = "vibe_code"`），内置**静默失效告警**（对比上游双池实际扣费变化），切换到 `API usage` 小池时需二次确认
- 📊 **近 10 天分池用量柱状图**：按 API / Vibe 出站池分色堆叠展示每日请求数与峰值，一目了然
- 🔑 **多用户密钥管理**：独立 `mvk_…` 密钥，支持按 Key 设置月额度（USD）、有效期、独立模型白名单、**单 Key 最大并发数（in-flight concurrency）**，可随时停用或重置用量
- 🚦 **上游全局并发上限 & 有界短排队**：支持设置上游全局最大并发数与满并发 FIFO 排队超时（设为 `0` 时满并发直接返回 `429`），普通响应、SSE 流式及客户端断连均自动释放槽位
- 🛡️ **双层模型白名单**：全局白名单 + 单 Key 白名单同时生效，支持 `mistral-*` 前缀通配，`/v1/models` 按当前 Key 自动过滤
- 🔄 **上游账号池与故障转移**：支持多上游 Key 轮询 / 最少使用优先，遇到 `401/403/429/5xx` 自动切换（注：作者仅在单上游账号下做过实测，多账号 / 多 Key 效果未验证）
- 📜 **服务端分页请求日志**：每页 20 条，记录时间、用户、模型、出站池、状态、耗时、tokens、估算费用与是否流式
- 🎨 **浅色 / 夜间 / 自动主题**：顶栏一键切换 Light / Night / Auto（跟随系统配色），偏好持久化至浏览器本地

![概览控制台](docs/screenshot-overview.png)

![设置界面](docs/screenshot-settings.png)

---

## 30 秒上手（本地）

```bash
git clone https://github.com/Blueman3112/mistral-vibe-switcher.git
cd mistral-vibe-switcher

# 方式一：使用初始化脚本生成 data/config.json（无需 npm install）
node scripts/init.mjs --key mstrl_xxx --password '你的面板密码' --user alice --quota 10
node server.js

# 方式二：直接用环境变量启动（首次启动自动生成配置）
PANEL_PASSWORD='你的面板密码' MISTRAL_KEY='mstrl_xxx' node server.js
```

打开 <http://127.0.0.1:3124/> 登录网页控制台即可管理上游账号、用户密钥、并发与白名单。若首次启动未传入密码，会随机生成并写入 `data/initial-password.txt`。

### 本机部署常见坑点（网络与命令行）

- **控制台显示「读取预算失败」且模型列表为空**：
  - 若本机无法直连 `api.mistral.ai`、必须经由本地代理（如 `http://127.0.0.1:7890`）访问，Node.js 内置 `fetch` 默认不会读取 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量；未装 `undici` 时启动日志会打印 `[代理] 启用失败，回退直连`。
  - **解决（二选一）**：
    1. 在项目目录安装 `undici` 后重启：
       ```bash
       npm i undici
       node server.js
       ```
       启动日志出现 `[代理] 出站请求经 http://...` 即表示代理已生效；
    2. 或在代理客户端开启 **TUN / 虚拟网卡模式**，接管本机 Node 进程直连流量。
- **Windows `cmd.exe` 单引号问题**：Windows CMD 不会剥离参数里的单引号，执行 `--password '12345678'` 会把两侧单引号一并写入密码；在 CMD 下请改用双引号 `--password "12345678"` 或直接不加引号。

---

## Docker 部署

```bash
node scripts/init.mjs --key mstrl_xxx --password '你的面板密码'
# 或：mkdir -p data && cp config.example.json data/config.json 后填入你的上游 Key
docker compose up -d --build
```

容器仅绑定 `127.0.0.1:3124`，生产环境建议前置 Cloudflare Tunnel、nginx 或 Caddy 提供 HTTPS。

### nginx 反代示例

```nginx
location / {
    proxy_pass http://127.0.0.1:3124;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_buffering off;          # SSE 流式响应必须关闭缓冲
    proxy_read_timeout 600s;
}
```

### Cloudflare Tunnel 示例

```yaml
ingress:
  - hostname: mps.example.com
    service: http://127.0.0.1:3124
  - service: http_status:404
```

---

## 客户端接入

```text
Base URL: https://mps.example.com/v1
API Key:  mvk_…（在控制台「用户密钥」创建）
Model:    mistral-vibe-cli-latest / mistral-large-4 / codestral-2508 / …
```

支持 Cline、Roo Code、OpenCode、Cherry Studio 等 **OpenAI Chat Completions** 兼容客户端；暂不支持 OpenAI `/v1/responses` 与 Anthropic `/v1/messages`（Claude Code 需经 `magpie` 等协议转换桥接后接入）。鉴权支持 `Authorization: Bearer mvk_…` 或 `x-api-key: mvk_…`。

### 请求透传与兼容改写

- 默认 `vibe` 出站池下会在转发前注入 `metadata.call_source = "vibe_code"`（重新序列化 JSON）；切换为 `api` 池时，若消息不含 `reasoning_*` 字段且模型名无需归一化，聊天请求按**原始字节透传**。非流式原样透传上游状态码与错误 JSON；流式按字节转发 SSE。
- 当消息体携带 `reasoning_content` / `reasoning` / `reasoning_details` 时，按 [magpie-mistral-code](https://github.com/songlairui/magpie-mistral-code) 的 `mistralBody` 规则归一为 `content` 里的 `{type:"thinking"}` 片段并移除原字段，避免 Mistral 返回 `422 extra_forbidden`。
- 模型名容错：自动剥离特定 provider 前缀（`ownmistral` / `mistral-vibe` / `mistral` / `openai`）与末尾 `[1m]` 后缀，原始请求名记入日志 `requestedModel`。
- 不透传客户端自定义请求头，仅发送 `Authorization` / `Accept` / `Content-Type`。

---

## 常用接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 健康检查，返回版本 |
| GET | `/v1/models` | 可用模型列表（按当前 Key 白名单过滤） |
| POST | `/v1/chat/completions` | 聊天补全（支持 SSE 流式） |
| POST | `/v1/embeddings` | 向量嵌入 |
| POST | `/v1/fim/completions` | Codestral FIM 代码补全 |
| GET | `/v1/billing/budget` | 上游月度预算 |
| GET | `/v1/billing/subscription` | 上游订阅信息 |
| GET | `/v1/me` | 当前 Key 的额度、并发上限与本月用量 |

---

## 配置参考（`config.example.json`）

| 字段 | 说明 |
| --- | --- |
| `port` | 服务监听端口（默认 `3124`，可用 `PORT` 环境变量覆盖） |
| `upstream.outboundProxy` | 可选 HTTP 出站代理（留空或 `off` 为直连；启用代理需额外 `npm i undici`，且修改后需重启进程生效） |
| `upstream.timeoutMs` | 上游请求超时毫秒数（默认 `300000`） |
| `accounts` | 上游 Mistral 账号池（`name` / `key` / `enabled` / `note`） |
| `strategy` | 调度策略：`round-robin`（轮询）或 `least-used`（最少使用优先） |
| `keys` | 下游用户密钥列表（支持 `quotaUsd` / `maxConcurrency` / `expiresAt` / `modelAllowlist`） |
| `settings.billingPool` | 出站计费池：`vibe`（默认）或 `api` |
| `settings.upstreamMaxConcurrency` | 上游全局最大并发数（`0` = 不限） |
| `settings.upstreamQueueTimeoutMs` | 满并发排队等待超时毫秒数（默认 `10000`，`0` = 直接返回 `429`） |
| `settings.rateLimitPerMin` | 单 Key 每分钟请求数上限（`0` = 不限） |
| `settings.maxLogs` | 内存与日志文件保留条数上限（默认 `500`，修改后需重启进程生效） |
| `settings.modelAllowlist` | 全局模型白名单（留空 = 全部允许） |

---

## 目录结构

```text
server.js            HTTP 服务、路由、鉴权、代理转发、并发控制与面板 API
lib/config.js        配置读写、scrypt 密码哈希、Key 生成
lib/concurrency.js   单 Key 并发限制器与上游全局并发/FIFO 队列
lib/pool-drift.js    Vibe 出站池静默失效检测器
lib/store.js         按天/按池用量统计与日志持久化分页
lib/mistral.js       上游访问、模型缓存、价格表、预算与 thinking 归一化
public/              控制台前端（原生 HTML / CSS / JS，无构建步骤）
scripts/init.mjs     初始化生成 data/config.json
config.example.json  脱敏示例配置
data/                运行时数据（已在 .gitignore 排除，切勿提交）
```

---

## 安全提醒

- `data/`、`config.json`、`.env` 含明文上游 Key 与密码哈希，已在 `.gitignore` 中排除，**切勿提交或公开分享**。
- 面板密码至少 8 位；公网暴露建议额外叠加 Cloudflare Access 或 IP 白名单。
- 费用按 Mistral 官方列表价（`lib/mistral.js` 中的 `PRICES`）估算，缓存命中按 `cache_read` 计价，与上游实际账单可能存在轻微尾差。
- 上游 Key 如不慎泄露，请立即前往 Mistral 控制台轮换。

## 致谢与灵感来源

- [LINUX DO 社区](https://linux.do/) —— 诸多实践思路与社区分享来源
- [cline-pass-switcher](https://github.com/munmunjaklin458-afk/cline-pass-switcher) —— 本项目的整体架构、零依赖代理形态与控制台设计灵感来源
- [magpie-mistral-code](https://github.com/songlairui/magpie-mistral-code) —— `reasoning_*` 思考字段转 `{type:"thinking"}` 的 `mistralBody` 归一化规则参考

## License

[MIT](LICENSE)
