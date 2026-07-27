// 配置。Node 下从 process.env(+ .env)读;Cloudflare Worker 下由 configure(env) 注入。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const isNode = typeof process !== 'undefined' && !!process.versions?.node;
let ROOT = '';
try {
  ROOT = path.dirname(fileURLToPath(import.meta.url));
} catch {
  ROOT = '';
}

// 极简 .env 加载(仅 Node)。
function loadDotEnv() {
  if (!isNode || !ROOT) return;
  try {
    const envPath = path.join(ROOT, '.env');
    if (!fs.existsSync(envPath)) return;
    for (const rawLine of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
        val = val.slice(1, -1);
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch {
    /* require 不可用就跳过 */
  }
}

// 用空对象占位,由 configure() 填充(就地修改,保证已 import 的模块看到更新)。
export const config = {};

// source: Node 用 process.env;Worker 用 env 绑定对象。
export function configure(source = {}) {
  if (isNode) loadDotEnv();
  const env = { ...(isNode ? process.env : {}), ...source };
  // 分类 provider:显式指定,或按填了哪个 key 自动推断
  const provider =
    env.CLASSIFIER_PROVIDER || (env.LLM_API_KEY ? 'openai' : 'anthropic');
  Object.assign(config, {
    port: Number(env.PORT) || 8787,
    statusBase: (env.STATUS_BASE || 'https://status.claude.com').replace(/\/$/, ''),

    xBearerToken: env.X_BEARER_TOKEN || '',
    xAccounts: (env.X_ACCOUNTS || 'ClaudeDevs,AnthropicAI,claudeai')
      .split(',')
      .map((s) => s.trim().replace(/^@/, ''))
      .filter(Boolean),
    xMaxResults: Math.min(Math.max(Number(env.X_MAX_RESULTS) || 20, 5), 100),

    classifyMode: env.CLASSIFY_MODE || 'hybrid',
    classifierProvider: provider, // 'anthropic' | 'openai'(DeepSeek 等兼容端点)
    anthropicApiKey: env.ANTHROPIC_API_KEY || '',
    llmApiKey: env.LLM_API_KEY || '', // OpenAI 兼容端点的 key(如 DeepSeek)
    llmBaseUrl: (env.LLM_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, ''),
    reasoningEffort: env.REASONING_EFFORT || '', // DeepSeek V4 思考深度:'high' | 'max'(留空=不开思考)
    classifierModel:
      env.CLASSIFIER_MODEL || (provider === 'openai' ? 'deepseek-v4-flash' : 'claude-opus-4-8'),

    pollIntervalSeconds: Math.max(Number(env.POLL_INTERVAL_SECONDS) || 600, 60),
    refreshToken: env.REFRESH_TOKEN || '',

    // Web Push(VAPID)。公钥可入仓 / 下发前端;私钥用 secret 注入。
    vapidPublicKey: env.VAPID_PUBLIC_KEY || '',
    vapidPrivateKey: env.VAPID_PRIVATE_KEY || '',
    vapidSubject: env.VAPID_SUBJECT || 'mailto:admin@claude-status.local',

    dataFile: ROOT ? path.join(ROOT, 'data', 'events.json') : 'data/events.json',
    fixturesFile: ROOT ? path.join(ROOT, 'data', 'fixtures', 'tweets.json') : 'data/fixtures/tweets.json',
    publicDir: ROOT ? path.join(ROOT, 'public') : 'public',
  });
  return config;
}

configure(); // Node 默认初始化

export function llmEnabled() {
  if (config.classifyMode === 'rules') return false;
  return config.classifierProvider === 'openai'
    ? !!config.llmApiKey
    : !!config.anthropicApiKey;
}

export function xEnabled() {
  return !!config.xBearerToken && config.xAccounts.length > 0;
}

export function pushEnabled() {
  return !!config.vapidPublicKey && !!config.vapidPrivateKey;
}
