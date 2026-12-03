// 初始化 data/config.json：写入上游账号、面板密码、会话密钥，可选生成首个用户 Key。
// 用法：
//   node scripts/init.mjs --key mstrl_xxx --password '面板密码' [--name 主账号] [--port 3124]
//                         [--user alice] [--quota 10]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { hashPassword, newId, newApiKey, DATA_DIR, CONFIG_PATH, DEFAULT_CONFIG } from '../lib/config.js';

const args = {};
for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    const v = process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[++i] : 'true';
    args[k] = v;
  }
}

if (!args.key) {
  console.error('缺少 --key（Mistral Vibe Key）');
  process.exit(1);
}

const password = args.password || crypto.randomBytes(9).toString('base64url');
const config = structuredClone(DEFAULT_CONFIG);
config.port = Number(args.port || 3124);
config.panel.passwordHash = hashPassword(password);
config.panel.sessionSecret = crypto.randomBytes(32).toString('hex');
config.accounts = [{
  id: newId('acc'),
  name: args.name || '主账号',
  key: String(args.key).trim(),
  enabled: true,
  note: args.note || '',
  createdAt: new Date().toISOString(),
}];

let initialKey = null;
if (args.user) {
  initialKey = newApiKey();
  config.keys = [{
    id: newId('k'),
    name: String(args.user),
    key: initialKey,
    enabled: true,
    quotaUsd: Number(args.quota || 0),
    expiresAt: null,
    createdAt: new Date().toISOString(),
  }];
}

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
try { fs.chmodSync(CONFIG_PATH, 0o600); } catch { /* Windows */ }

console.log(`已写入 ${path.resolve(CONFIG_PATH)}`);
console.log(`面板密码：${password}`);
if (initialKey) console.log(`初始用户 Key（${args.user}）：${initialKey}`);
