// Cloudflare Worker 入口。复用与 Node 版完全相同的 pipeline / classify / fetchTweets,
// 只是:配置来自 env 绑定、存储用 KV、抓取由 Cron Trigger 触发、静态资源走 ASSETS 绑定。
//
// 部署见 README「部署 · Cloudflare」。本文件无法在本沙箱里跑通,需 `wrangler dev/deploy` 验证。
import { configure, config, llmEnabled, xEnabled, pushEnabled } from './config.js';
import { runPipeline } from './src/pipeline.js';
import { buildRss } from './src/rss.js';
import {
  broadcast,
  diffStatus,
  statusSnapshot,
  statusPayload,
  eventPayload,
  notifiableEvents,
  isValidSubscription,
  MAX_SUBS,
} from './src/notify.js';

const DOC_KEY = 'doc';
const LEGACY_SUBS_KEY = 'push_subs'; // 旧的"全部订阅塞一个数组"键(已迁移到 per-endpoint)
const SUB_PREFIX = 'sub:'; // 每条订阅一个 KV 键 sub:<sha256(endpoint)>,消除读改写竞态
const SNAP_KEY = 'status_snap';

async function sha256hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function kvSubKey(endpoint) {
  return SUB_PREFIX + (await sha256hex(endpoint));
}

// 旧数组键 -> per-endpoint 键的一次性迁移(幂等;迁移后 legacy 删除,后续 get 直接 null)。
async function migrateLegacySubs(env) {
  const legacy = await env.STATUS_KV.get(LEGACY_SUBS_KEY, 'json');
  if (legacy == null) return;
  if (Array.isArray(legacy)) {
    for (const s of legacy) {
      if (s && s.endpoint) await env.STATUS_KV.put(await kvSubKey(s.endpoint), JSON.stringify(s));
    }
  }
  await env.STATUS_KV.delete(LEGACY_SUBS_KEY);
}

// 列出所有订阅(分页)。只在真正要发送时调用,所以读放大与"通知次数"成正比,而非 cron 频率。
async function kvListSubs(env) {
  await migrateLegacySubs(env);
  const subs = [];
  let cursor;
  do {
    const res = await env.STATUS_KV.list({ prefix: SUB_PREFIX, cursor });
    for (const k of res.keys) {
      const v = await env.STATUS_KV.get(k.name, 'json');
      if (v) subs.push(v);
    }
    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor);
  return subs;
}
async function kvCountSubs(env) {
  let n = 0;
  let cursor;
  do {
    const res = await env.STATUS_KV.list({ prefix: SUB_PREFIX, cursor });
    n += res.keys.length;
    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor);
  return n;
}
// 删除一批失效订阅(按 endpoint)
async function kvDeleteSubs(env, endpoints) {
  for (const ep of endpoints) await env.STATUS_KV.delete(await kvSubKey(ep));
}

// KV 自实现的 per-IP 限速(Workers 原生 Rate Limiting 绑定在本账户实测不生效)。
// 滑动到固定的 60s 窗口计数;到达上限后直接拒绝且不再写,把每窗口的 KV 写次数也封顶。
// 近似计数(KV 最终一致 + 读改写非原子):突发下可能略放行,但仍能封住持续滥刷。
const RL_PREFIX = 'rl:';
const RL_LIMIT = 10; // 每 IP 每窗口最多 10 次
const RL_WINDOW_MS = 60000;
async function rateLimited(env, ip) {
  const bucket = Math.floor(Date.now() / RL_WINDOW_MS);
  const key = `${RL_PREFIX}${ip}:${bucket}`;
  const n = parseInt((await env.STATUS_KV.get(key)) || '0', 10);
  if (n >= RL_LIMIT) return true;
  await env.STATUS_KV.put(key, String(n + 1), { expirationTtl: 120 }); // TTL 最小 60s
  return false;
}

async function kvLoadDoc(env) {
  const v = await env.STATUS_KV.get(DOC_KEY, 'json');
  return v && typeof v === 'object'
    ? { since: v.since || {}, events: v.events || [], userIds: v.userIds || {} }
    : { since: {}, events: [], userIds: {} };
}

async function kvSaveDoc(env, doc) {
  const events = [...(doc.events || [])].sort(
    (a, b) => new Date(b.created_at) - new Date(a.created_at)
  );
  await env.STATUS_KV.put(
    DOC_KEY,
    JSON.stringify({
      updated_at: new Date().toISOString(),
      since: doc.since || {},
      userIds: doc.userIds || {}, // 缓存 account->id,避免每次 cron 都查
      events,
    })
  );
  return events;
}

async function poll(env) {
  configure(env);
  const before = await kvLoadDoc(env);
  const beforeIds = new Set((before.events || []).map((e) => e.id)); // 跑 pipeline 前的事件集
  const { doc, stats } = await runPipeline(before);
  await kvSaveDoc(env, doc);
  console.log(`[cron] mode=${stats.mode} fetched=${stats.fetched} new=${stats.added} total=${stats.total}`);
  // 推送尽力而为,绝不阻塞 / 拖垮 cron
  try {
    await runNotifications(env, doc, beforeIds);
  } catch (e) {
    console.log('[push] notify failed:', String(e));
  }
  return stats;
}

async function fetchStatusSnapshot() {
  try {
    const r = await fetch(`${config.statusBase}/api/v2/summary.json`, {
      headers: { 'user-agent': 'claude-status-website/0.1' },
    });
    if (!r.ok) return null;
    return statusSnapshot(await r.json());
  } catch {
    return null;
  }
}

// cron 跑完后:① 状态翻转推送 ② 新增的关注类事件推送。
async function runNotifications(env, doc, beforeIds) {
  if (!pushEnabled()) return;
  const vapid = {
    publicKey: config.vapidPublicKey,
    privateKey: config.vapidPrivateKey,
    subject: config.vapidSubject,
  };

  // 订阅惰性加载:只在真有东西要发时才 list KV(读放大 ∝ 通知次数,而非 cron 频率)。
  let subs = null;
  const deliver = async (payload) => {
    if (subs === null) subs = await kvListSubs(env);
    if (!subs.length) return;
    const { expired } = await broadcast(subs, payload, vapid);
    if (expired.length) {
      subs = subs.filter((s) => !expired.includes(s.endpoint));
      await kvDeleteSubs(env, expired); // per-key 删除,无读改写竞态
    }
  };

  // ① 状态:与上次快照比对(首次无快照只存不推,避免上线即误报)
  const prevSnap = await env.STATUS_KV.get(SNAP_KEY, 'json');
  const curr = await fetchStatusSnapshot();
  if (curr) {
    await env.STATUS_KV.put(SNAP_KEY, JSON.stringify(curr));
    for (const c of diffStatus(prevSnap, curr)) await deliver(statusPayload(c));
  }

  // ② 新增事件(pipeline 跑完后 doc.events 里 id 不在 beforeIds 的)
  const fresh = notifiableEvents((doc.events || []).filter((e) => !beforeIds.has(e.id)));
  for (const e of fresh) await deliver(eventPayload(e));
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export default {
  // Cron Trigger:定时抓取 + 分类 + 写 KV
  async scheduled(event, env, ctx) {
    ctx.waitUntil(poll(env));
  },

  async fetch(req, env, ctx) {
    configure(env);
    const url = new URL(req.url);
    const p = url.pathname;

    if (p === '/api/health') {
      return json({
        ok: true,
        time: new Date().toISOString(),
        runtime: 'cloudflare-worker',
        x_enabled: xEnabled(),
        llm_enabled: llmEnabled(),
        provider: config.classifierProvider,
        model: config.classifierModel,
        accounts: config.xAccounts,
      });
    }

    if (p === '/api/events') {
      const doc = await kvLoadDoc(env);
      let events = doc.events || [];
      const type = url.searchParams.get('type');
      if (type) events = events.filter((e) => e.category === type);
      return json({ updated_at: new Date().toISOString(), count: events.length, events });
    }

    if (p === '/feed.xml' || p === '/rss.xml') {
      const doc = await kvLoadDoc(env);
      const xmlBody = buildRss(doc.events || [], {
        lang: url.searchParams.get('lang') || 'zh',
        type: url.searchParams.get('type') || '',
        base: url.origin,
      });
      return new Response(xmlBody, {
        headers: {
          'content-type': 'application/rss+xml; charset=utf-8',
          'cache-control': 'public, max-age=300',
        },
      });
    }

    if (p === '/api/refresh' && req.method === 'POST') {
      if (config.refreshToken) {
        // 只收 header,不收 ?token=(避免 token 落进访问日志 / 浏览器记录 / Referer)
        const tok = req.headers.get('x-refresh-token');
        if (tok !== config.refreshToken) return json({ ok: false, error: 'unauthorized' }, 401);
      }
      const stats = await poll(env);
      return json({ ok: true, stats });
    }

    // ---------- Web Push ----------
    // 前端拿公钥来订阅(私钥永不下发)
    if (p === '/api/push/config') {
      return json({ enabled: pushEnabled(), publicKey: config.vapidPublicKey });
    }
    if (p === '/api/push/subscribe' && req.method === 'POST') {
      // 限速:公开端点,按来源 IP 限流,防刷爆 KV / 噪音订阅
      const ip = req.headers.get('cf-connecting-ip') || 'unknown';
      if (await rateLimited(env, ip)) return json({ ok: false, error: 'rate limited' }, 429);
      const sub = await req.json().catch(() => null);
      if (!(await isValidSubscription(sub)))
        return json({ ok: false, error: 'invalid subscription' }, 400);
      await migrateLegacySubs(env); // 先把旧数组键排空,exists/count 才权威
      const key = await kvSubKey(sub.endpoint);
      const exists = await env.STATUS_KV.get(key);
      if (!exists) {
        if ((await kvCountSubs(env)) >= MAX_SUBS)
          return json({ ok: false, error: 'subscriber limit reached' }, 507);
      }
      // per-endpoint 键 = 幂等写,无读改写竞态
      await env.STATUS_KV.put(
        key,
        JSON.stringify({ endpoint: sub.endpoint, keys: sub.keys, created_at: new Date().toISOString() })
      );
      return json({ ok: true });
    }
    if (p === '/api/push/unsubscribe' && req.method === 'POST') {
      const body = await req.json().catch(() => null);
      const endpoint = body?.endpoint;
      if (!endpoint || typeof endpoint !== 'string') return json({ ok: false, error: 'missing endpoint' }, 400);
      await migrateLegacySubs(env); // 先排空旧数组键,避免删完又被迁移"复活"
      await env.STATUS_KV.delete(await kvSubKey(endpoint)); // 幂等删除
      return json({ ok: true });
    }
    // 给所有订阅发一条测试通知(用 REFRESH_TOKEN 保护,避免被人当喇叭)
    if (p === '/api/push/test' && req.method === 'POST') {
      // 失败关闭:没设 REFRESH_TOKEN 就直接禁用这个调试端点(避免被当喇叭)
      if (!config.refreshToken || req.headers.get('x-refresh-token') !== config.refreshToken)
        return json({ ok: false, error: 'unauthorized' }, 401);
      if (!pushEnabled()) return json({ ok: false, error: 'push not configured' }, 503);
      const subs = await kvListSubs(env);
      const { sent, expired } = await broadcast(
        subs,
        { kind: 'test', title: '🔔 测试通知 · Test', body: '通知通道已打通 · Push works', tag: 'test', url: '/' },
        { publicKey: config.vapidPublicKey, privateKey: config.vapidPrivateKey, subject: config.vapidSubject }
      );
      if (expired.length) await kvDeleteSubs(env, expired);
      return json({ ok: true, sent, expired: expired.length });
    }

    // 可选:状态代理(前端默认直连 status.claude.com,这里仅作兜底)
    if (p === '/api/status') {
      try {
        const r = await fetch(`${config.statusBase}/api/v2/summary.json`);
        return new Response(await r.text(), {
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        });
      } catch (e) {
        return json({ ok: false, error: String(e) }, 502);
      }
    }

    // 其余交给静态资源绑定(public/)
    return env.ASSETS.fetch(req);
  },
};
