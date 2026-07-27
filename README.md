# Claude 状态站 · Claude Status Board

**简体中文** | [English](README.en.md)

一个轻量自托管的小网站，把两类信息汇到一处：

1. **Claude 是否正常 / "Claude down"** —— 实时拉取官方状态页 `status.claude.com`（Statuspage API），显示总体状态、各组件状态灯、进行中的事件和计划维护。
2. **官方动态（额度重置 / 新模型 / 新功能）** —— 抓取官方 X(Twitter) 账户（默认 `@ClaudeDevs`、`@AnthropicAI`、`@claudeai`）的推文，自动**分类**成 `reset / new_model / new_feature / news / other` 五类（看板默认展示前三类，`news`/`other` 归档不显示），并为额度重置抽取「范围 / 影响 / 覆盖 / 类型」等结构化字段。

> 为什么 reset 信息靠 X 而不是状态页：官方的"提前 reset / 部分用户 / 覆盖哪些额度"这类说明，通常是 `@ClaudeDevs` 这样的账户用大白话发的（见种子数据里的真实推文），状态页只记录事故本身。所以本站做的是**混合**：down/事故 ← 状态页，重置/新模型/新闻 ← X。

---

## 架构

纯 Node（极少依赖）+ 静态前端，无需打包：

```
server.js              HTTP 服务：托管 public/ + /api/* 接口
config.js             配置 + 极简 .env 加载
src/
  statusProxy.js      代理 + 缓存 status.claude.com，做 down 判断
  fetchTweets.js      X API v2 抓取；无 token 时回退 fixtures
  classify.js         分类：关键词规则 + 可选 Claude API（结构化输出）
  pipeline.js         运行时无关的核心流水线（Node 与 Cloudflare 共用）
  poller.js           Node 常驻进程的定时轮询（调 pipeline，写本地文件）
  store.js            data/events.json 读写（{ since, events }）
data/
  fixtures/tweets.json  种子推文（含截图里的真实 reset 推文）
  events.json           分类结果（运行时生成，已 gitignore）
public/
  index.html / styles.css / app.js   中英双语前端（瑞士极简风）
worker.js             Cloudflare Worker 入口（Cron + KV + 静态资源）
wrangler.toml         Cloudflare 部署配置
```

**数据流**：定时任务跑 `pipeline.runPipeline` → 用每账户的 `since_id` **只抓新推**（按量付费下省钱关键）→ 只对没见过的 id 调分类 → 合并存盘（Node 写 `data/events.json`，CF 写 KV）。前端**直连 `status.claude.com` 拿实时状态**（CORS 开放，失败再退 `/api/status`），动态从 `/api/events` 读。

---

## 快速开始

```bash
# 1. 复制配置（可全部留空，先用假数据跑通）
cp .env.example .env

# 2.（可选）装依赖：仅 Claude 分类用得到 @anthropic-ai/sdk
npm install

# 3. 启动
npm start
# -> http://localhost:8787
```

**不填任何 key/token 也能直接看到成品**：此时用 `data/fixtures/tweets.json` 里的种子数据（含你截图里的两条真实 `@ClaudeDevs` reset 推文）+ 纯关键词规则分类，整条流水线照常运行。

---

## 接入真实数据

### 1) X / Twitter API（抓真实推文）

读取**别人**账户的 timeline 需要付费的 X API。**2026 年起新开发者默认走「按量付费」**（老的 $100/$200 Basic 等固定档对新注册关闭）：读 1 条推文约 **$0.005**、查 1 个用户约 **$0.010**，免费档基本读不了别人的推文。

> 成本关键在**增量抓取**:本项目对每个账户记录 `since_id`,每次只拉新推。官方账户一天就发几条,配上低频 cron,个人用户一个月通常几美元;若每次都全量拉则会被定时轮询烧爆。

拿到 Bearer Token 后：

```ini
# .env
X_BEARER_TOKEN=AAAA...your-bearer-token
X_ACCOUNTS=ClaudeDevs,AnthropicAI,claudeai
```

填上后自动从 fixtures 切到真实抓取（`/api/health` 里 `x_enabled` 会变 `true`）。任一账户抓取失败不影响其它账户；全部失败时回退到 fixtures，保证页面不空。

### 2) LLM 智能分类（更准，可选 provider）

纯规则对"含糊推文"会判错（例：Jun 19 那条真实范围是"受影响的 ~3% 用户"，规则却因为命中 "everyone" 标成了全员），而且 thread 合并后需要**总结**。LLM 能正确抽取范围/影响 + 产出中英文摘要。支持两种 provider：

```ini
# .env —— 方案 A：DeepSeek / 任意 OpenAI 兼容端点（便宜，推荐）
CLASSIFY_MODE=hybrid
LLM_API_KEY=sk-...
LLM_BASE_URL=https://api.deepseek.com   # 默认值，可省
CLASSIFIER_MODEL=deepseek-v4-flash      # 或 deepseek-v4-pro；旧名 deepseek-chat 已下线

# 方案 B：Anthropic Claude
CLASSIFY_MODE=hybrid
ANTHROPIC_API_KEY=sk-ant-...
CLASSIFIER_MODEL=claude-haiku-4-5
```

- `CLASSIFIER_PROVIDER` 不填会**自动推断**：填了 `LLM_API_KEY` 走 openai（DeepSeek），否则走 anthropic。
- DeepSeek 走原生 `fetch`（零额外依赖）+ `response_format: json_object`；Claude 走 SDK 的结构化输出。两者的返回都经 `normalize()` 收敛成稳定字段，LLM 出错自动回退规则。

---

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 运行状态、是否启用 X / Claude、上次轮询信息 |
| GET | `/api/status` | 代理后的 status.claude.com（含 `down` 布尔、组件、事件、计划维护）；`?force=1` 跳过缓存 |
| GET | `/api/events` | 分类后的事件；`?type=reset\|new_model\|new_feature\|news` 过滤 |
| GET | `/feed.xml`（`/rss.xml`） | RSS 2.0 输出；`?lang=zh\|en`、`?type=` 过滤（默认排除 news/other，与看板一致） |
| POST | `/api/refresh` | 立刻触发一次抓取+分类。设了 `REFRESH_TOKEN` 时必须带 `x-refresh-token` 头（防止公网被刷爆产生费用） |
| GET | `/api/push/config` | 返回 `{ enabled, publicKey }`（VAPID 公钥），前端据此订阅 |
| POST | `/api/push/subscribe` | 保存一条浏览器推送订阅（仅接受已知 push 服务域名 + 合法密钥） |
| POST | `/api/push/unsubscribe` | 按 `{ endpoint }` 删除订阅 |
| POST | `/api/push/test` | 给所有订阅发一条测试通知。**必须**带 `x-refresh-token`（没设 `REFRESH_TOKEN` 时此端点直接禁用） |

> 前端的 **⟳** 按钮只重新读取已存数据,**不**触发付费抓取;真正的抓取交给后端 cron / 定时任务。

事件对象（reset 示例）：

```json
{
  "id": "...", "account": "ClaudeDevs", "url": "https://x.com/...",
  "created_at": "2026-06-19T23:50:00.000Z",
  "category": "reset",
  "scope": "partial", "affected": "~3% of Claude Code Max and Pro users",
  "coverage": "5-hour and weekly usage limits", "reset_type": "incident",
  "title_zh": "...", "title_en": "...", "summary_zh": "...", "summary_en": "...",
  "classifier": "claude", "sample": false
}
```

---

## 通知 · Web Push

服务状态或官方动态有变化时,向已订阅的浏览器推送系统级通知。
零依赖自写实现(`src/webpush.js`,纯 Web Crypto,Node 与 Worker 通用),标准 VAPID,**无需 Apple 开发者账号**。

**会推什么**(cron 跑完后比对上一轮 KV 快照):
- **服务组件**:任一顶层组件状态跃迁(正常 ↔ 性能降级 ↔ 部分中断 ↔ 重大中断 ↔ 维护)。同一轮多个组件变化合并成**一条**通知。
- **事故**:status 页 incident 的新建 / 更新 / 解决,各推一条(同一事故的后续更新覆盖前一条)。
- **官方动态**:新增的 `reset` / `new_model` / `new_feature` 事件(`news` / `other` 不推,与看板一致)。
- 首次运行(无上一轮快照)只存不推,避免上线即误报。

- **桌面 Safari / Chrome / Firefox / Edge**:点右上角 🔔 授权即可。
- **iOS**:需先在 Safari 里「分享 ↑ → 添加到主屏幕」,从主屏打开后才能订阅(Apple 限制,普通标签页无 PushManager);界面会自动提示。

部署前生成一对 VAPID 密钥(只需一次):

```bash
npm run gen:vapid
# 打印 VAPID_PUBLIC_KEY= / VAPID_PRIVATE_KEY=
#   公钥/私钥/subject 都用 npx wrangler secret put 注入(见「部署」一节),不入仓
#   本地开发则写进 .env;VAPID_SUBJECT 设成你的 mailto:邮箱(push 服务要求)
npm run gen:icons      # (可选)重新生成 PWA / 通知图标
```

订阅在 KV 里**每条一个键** `sub:<sha256(endpoint)>`(幂等写/删,无读改写竞态),状态快照存 `status_snap`;cron 跑完后比对并群发(惰性加载订阅,只在真要发时才枚举),失效订阅(404/410)自动删除。本地开发时订阅存 `data/push-subs.json`(已 gitignore)。

**安全要点**(经三轮独立 Codex 审查):
- `/subscribe` 公开(必须),但只接受白名单 push 服务域名(FCM / Apple / Mozilla / Windows)+ `https` + **真正在 P-256 曲线上**的 p256dh + 16B auth + endpoint 长度上限 —— 否则攻击者可提交内网/任意 URL,让 cron 群发时把它当 **SSRF 跳板**。
- 按 IP 限速(KV 实现,10 次/分;Cloudflare 原生 Rate Limiting 绑定在本账户实测不生效,故自实现)+ 订阅数上限 `MAX_SUBS`。
- `/test` 没设 `REFRESH_TOKEN` 即禁用(失败关闭);群发并发分批 + 单条超时;通知点击在 SW 内强制规范化为本站同源(无开放重定向);负载按 RFC 8291 端到端加密,push 服务也读不到内容;VAPID 私钥只在 secret。

## 部署

两种形态，逻辑完全共用（`pipeline.js` / `classify.js` / `fetchTweets.js`），只是存储和调度的「壳」不同。

### A) Cloudflare（推荐：几乎全免费，cron 灵活）

静态前端走 ASSETS 绑定，分类结果存 KV，抓取由 Cron Trigger 触发。`worker.js` + `wrangler.toml` 已就绪。

```bash
npm install                       # 装 wrangler
npx wrangler login

# 1. 建 KV，把返回的 id 填进 wrangler.toml 的 kv_namespaces.id
npx wrangler kv namespace create STATUS_KV

# 2. 注入密钥（不进仓库）
npx wrangler secret put X_BEARER_TOKEN
npx wrangler secret put LLM_API_KEY        # DeepSeek key（provider=openai 时用这个；用 Claude 才换成 ANTHROPIC_API_KEY）
npx wrangler secret put REFRESH_TOKEN      # 必设：锁住 /api/refresh，否则公网可触发付费抓取
npx wrangler secret put VAPID_PRIVATE_KEY   # 通知：npm run gen:vapid 打印的私钥
npx wrangler secret put VAPID_PUBLIC_KEY    # 通知：npm run gen:vapid 打印的公钥
npx wrangler secret put VAPID_SUBJECT       # 通知：你的联系邮箱，如 mailto:you@example.com

# 3. 本地预览 / 部署
npm run cf:dev
npm run cf:deploy

# 4. 灌种子：把 data/events.json 写进 KV
#    （否则线上 /api/events 为空，且空 since 游标会让首次 cron 全量重抓+重分类）
npm run cf:seed
```

- 抓取频率在 `wrangler.toml` 的 `[triggers] crons` 改（默认按时段自适应：官方账户活跃的美西白天每 5 分钟，其余时段每 30 分钟；靠 `since_id` 增量，提高频率几乎不增成本）。
- 想手动触发一次:`curl -X POST https://<your-worker>/api/refresh -H "x-refresh-token: <REFRESH_TOKEN>"`。
- 状态由前端直连 `status.claude.com`,所以即使只部署静态部分也有实时状态。

> 注:`worker.js` 复用了与本地完全相同的核心逻辑(已在 Node 下验证),但 Cloudflare 运行时(KV/cron/资源绑定/SDK 打包)需用 `wrangler dev/deploy` 实测;`compatibility_flags = ["nodejs_compat"]` 已开。

### B) 常驻 Node（最省事，零改写）

现成的 `server.js` 丢到任何能跑 Node ≥20 的地方(Fly.io / Railway / Render / VPS / 容器):

```bash
npm install && npm start          # 读 .env，setInterval 轮询，写 data/events.json
```

- `data/events.json` 是本地文件 —— 在**易失文件系统**上不持久;用持久卷,或换 A 方案。
- 反代(Nginx/Caddy)转发到 `PORT`,加 HTTPS。

### 两种都要做的安全项

- 密钥(`X_BEARER_TOKEN` / `ANTHROPIC_API_KEY`)只放服务端 env / wrangler secret,**绝不进前端**。
- 设 `REFRESH_TOKEN`,把 `/api/refresh` 锁上(否则公网谁都能触发付费抓取)。
- 靠 `since_id` 增量 + 低频 cron + X 的 200 万/月上限控制成本。

---

## 备注

- 种子数据里标 `sample: true` 的（新模型 / 新闻各一条）只是占位示例，前端会显示「示例数据」徽标；两条 reset 推文是截图里的真实内容。
- 分类器字段 `classifier` 会标明该条是 `rules` / `claude` / `rules(fallback)`，方便排查。

---

## 许可证

[MIT](LICENSE)
