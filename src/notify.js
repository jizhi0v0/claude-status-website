// 决定"推什么"+ 群发。运行时无关:存储 I/O(KV / 本地文件)由调用方注入。
import { sendPush, b64urlToBytes } from './webpush.js';

const subtle = globalThis.crypto.subtle;

// 安全:只接受已知 push service 的 endpoint。subscribe 是公开端点,若放任任意 URL,
// 群发时 broadcast 会 fetch(endpoint),等于把定时任务变成 SSRF 跳板(可打内网/任意主机)。
const ALLOWED_PUSH_HOSTS = [
  'fcm.googleapis.com', // Chrome / Android
  'web.push.apple.com', // Safari / iOS
  'updates.push.services.mozilla.com', // Firefox
  '.notify.windows.com', // Edge / Windows(含子域)
];
export const MAX_SUBS = 10000; // 订阅总数上限,兜底防 KV 被灌爆 / 拖慢群发
const MAX_ENDPOINT_LEN = 1024; // 真实 push endpoint 通常 <300 字符,1024 已很宽

// 校验一条订阅:https + 已知 push 主机 + 合法的 p256dh(P-256 曲线上的点)/ auth(16B)。
// 异步:p256dh 要真正 import 成 P-256 公钥才算数(拦截"长度对但非曲线点"的构造数据)。
export async function isValidSubscription(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || !sub.keys) return false;
  if (sub.endpoint.length > MAX_ENDPOINT_LEN) return false;
  let u;
  try {
    u = new URL(sub.endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const h = u.hostname.toLowerCase();
  const hostOk = ALLOWED_PUSH_HOSTS.some((d) => (d.startsWith('.') ? h.endsWith(d) : h === d));
  if (!hostOk) return false;
  try {
    const p = b64urlToBytes(sub.keys.p256dh);
    if (p.length !== 65 || p[0] !== 0x04) return false; // 未压缩 EC 公钥,必须 0x04 开头
    if (b64urlToBytes(sub.keys.auth).length !== 16) return false; // auth 机密
    // 真正校验是否落在 P-256 曲线上(非法点 import 会抛错)
    await subtle.importKey('raw', p, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  } catch {
    return false;
  }
  return true;
}

// 推送口径:关注类 + news(only other / sample 不推)。
const NOTIFY_CATEGORIES = new Set(['reset', 'new_model', 'new_feature', 'news']);
const CAT_EMOJI = { reset: '♻️', new_model: '✨', new_feature: '🧩', news: '📰' };

const INDICATOR_LEVEL = { none: 0, maintenance: 1, minor: 2, major: 3, critical: 4 };

// 组件状态文案(中英合一)。未知状态原样回退。
const COMP_LABEL = {
  operational: '正常 · operational',
  degraded_performance: '性能降级 · degraded',
  partial_outage: '部分中断 · partial outage',
  major_outage: '重大中断 · major outage',
  under_maintenance: '维护中 · maintenance',
};
const compLabel = (s) => COMP_LABEL[s] || s || 'unknown';
// 组件严重度排序,用来给"批量组件变化"挑一个代表 emoji。
const COMP_SEVERITY = {
  operational: 0,
  under_maintenance: 1,
  degraded_performance: 2,
  partial_outage: 3,
  major_outage: 4,
};
const COMP_EMOJI = ['🟢', '🔧', '🟠', '🟠', '🔴'];

const IMPACT_EMOJI = { none: '🔵', maintenance: '🔧', minor: '🟠', major: '🔴', critical: '🔴' };

// ---------- 状态快照 / 变化 ----------
// 快照按「组件」「事故」两个维度逐项记录,供下次比对(不再压成单个 down 布尔)。
export function statusSnapshot(summary) {
  const components = {};
  for (const c of summary?.components || []) {
    if (c.group) continue; // 只取顶层组件(与看板口径一致)
    components[c.id || c.name] = { name: c.name, status: c.status };
  }
  const incidents = {};
  for (const i of summary?.incidents || []) {
    incidents[i.id] = {
      name: i.name,
      status: i.status, // investigating / identified / monitoring / resolved
      impact: i.impact, // none / minor / major / critical
      updated_at: i.updated_at || '',
      latest: (i.incident_updates && i.incident_updates[0] && i.incident_updates[0].body) || '',
    };
  }
  return {
    ok: true,
    indicator: summary?.status?.indicator || 'unknown',
    description: summary?.status?.description || '',
    components,
    incidents,
  };
}

// 比对两份快照,返回「变化列表」(可能多条;无变化 / 首次 → 空数组)。
// 变化种类:{kind:'component', items:[{name,from,to}]}(同一轮合并成一条)
//          {kind:'incident', event:'new'|'update'|'resolved', id, name, status, impact, latest}
export function diffStatus(prev, curr) {
  if (!curr || curr.ok === false) return [];
  // 首次,或旧格式快照(无 components 字段)→ 只存不推,避免上线/迁移时误报一轮。
  if (!prev || !prev.components) return [];
  const changes = [];

  // A. 组件状态变化(顶层组件)。同一轮的多个组件变化合并成一条通知,避免刷屏。
  const pc = prev.components || {};
  const cc = curr.components || {};
  const items = [];
  for (const key of Object.keys(cc)) {
    const to = cc[key].status;
    const from = pc[key] && pc[key].status;
    if (from && from !== to) items.push({ name: cc[key].name, from, to });
    // 新出现的组件(无 from)不算变化,避免 statuspage 改结构时误报。
  }
  if (items.length) changes.push({ kind: 'component', items });

  // C. 事故:新建 / 更新 / 解决。
  const pi = prev.incidents || {};
  const ci = curr.incidents || {};
  for (const id of Object.keys(ci)) {
    const c = ci[id];
    const p = pi[id];
    if (!p) {
      changes.push({ kind: 'incident', event: 'new', id, ...c });
    } else if (p.status !== c.status || p.updated_at !== c.updated_at) {
      const event = c.status === 'resolved' ? 'resolved' : 'update';
      changes.push({ kind: 'incident', event, id, ...c });
    }
  }
  // 从 summary 里消失的事故 = 已解决(若上一轮还没标 resolved 才推,避免重复)。
  for (const id of Object.keys(pi)) {
    if (!ci[id] && pi[id].status !== 'resolved') {
      changes.push({ kind: 'incident', event: 'resolved', id, ...pi[id] });
    }
  }
  return changes;
}

// ---------- 通知文案(中英合一,一条通知里都给到)----------
// 接收 diffStatus 的单条变化,返回一条推送 payload。
export function statusPayload(change) {
  if (change.kind === 'component') {
    const items = change.items;
    const allRecovered = items.every((i) => i.to === 'operational');
    const worst = Math.max(...items.map((i) => COMP_SEVERITY[i.to] ?? 2));
    const emoji = allRecovered ? '🟢' : COMP_EMOJI[worst] || '🟠';
    const lines = items.map((i) => `${i.name}: ${compLabel(i.to)}`);
    return {
      kind: 'status',
      title: allRecovered
        ? '🟢 组件已恢复 · Component recovered'
        : `${emoji} 服务组件状态变化 · Component status`,
      body: lines.join(' / ').slice(0, 180),
      tag: 'status-components', // 组件类共用 tag:新变化覆盖旧通知,不堆叠
      renotify: true,
      url: '/',
    };
  }
  // incident
  const e = change.event;
  const emoji = e === 'resolved' ? '🟢' : IMPACT_EMOJI[change.impact] || '🟠';
  const verb =
    e === 'new'
      ? '新事故 · New incident'
      : e === 'resolved'
        ? '事故已解决 · Incident resolved'
        : '事故更新 · Incident update';
  return {
    kind: 'status',
    title: `${emoji} ${verb}：${change.name || ''}`.slice(0, 120),
    body: String(change.latest || change.status || '').slice(0, 180),
    tag: `incident-${change.id}`, // 同一事故共用 tag:后续更新覆盖前一条
    renotify: true,
    url: '/',
  };
}

export function eventPayload(e) {
  const emoji = CAT_EMOJI[e.category] || '🔔';
  const title = e.title_zh || e.title_en || '';
  const body = e.summary_zh || e.summary_en || e.title_en || '';
  return {
    kind: 'event',
    title: `${emoji} ${title}`.trim(),
    body: String(body).slice(0, 180),
    tag: `event-${e.id}`,
    category: e.category,
    url: '/',
  };
}

// 从"新增事件"里挑出该推送的(关注类 + 非示例数据)。
export function notifiableEvents(newEvents) {
  return (newEvents || []).filter((e) => NOTIFY_CATEGORIES.has(e.category) && !e.sample);
}

const BROADCAST_CONCURRENCY = 100; // 并发分批,避免一次 fan-out 出上万个并发 crypto+fetch
const SEND_TIMEOUT_MS = 10000; // 单条发送超时,慢端点不拖垮整批

// 群发一条 payload 给所有订阅。返回 { sent, expired:[endpoint...] }。
// 失效订阅(404/410)由调用方据 expired 清理。永不抛出(单条失败不影响其余)。
export async function broadcast(subscriptions, payload, vapid) {
  const expired = [];
  let sent = 0;
  for (let i = 0; i < subscriptions.length; i += BROADCAST_CONCURRENCY) {
    const batch = subscriptions.slice(i, i + BROADCAST_CONCURRENCY);
    await Promise.all(
      batch.map(async (sub) => {
        try {
          const res = await sendPush(sub, payload, vapid, { timeoutMs: SEND_TIMEOUT_MS });
          if (res.status === 404 || res.status === 410) {
            expired.push(sub.endpoint);
          } else if (res.ok) {
            sent++;
          } else {
            console.log(`[push] ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
          }
        } catch (e) {
          console.log('[push] send error:', String(e));
        }
      })
    );
  }
  return { sent, expired };
}
