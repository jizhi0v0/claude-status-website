// Node 常驻进程的轮询器:定时跑 runPipeline,结果写本地 events.json。
// (Cloudflare 上换成 Cron Trigger 调 runPipeline + 写 KV,见 worker.js)
import { config, pushEnabled } from '../config.js';
import { runPipeline } from './pipeline.js';
import {
  loadDoc,
  saveDoc,
  loadSubs,
  saveSubs,
  loadStatusSnap,
  saveStatusSnap,
} from './store.js';
import {
  broadcast,
  diffStatus,
  statusSnapshot,
  statusPayload,
  eventPayload,
  notifiableEvents,
} from './notify.js';

let timer = null;
let lastRun = null;

// 与 worker.runNotifications 对等的本地版(订阅 / 快照存本地文件)。
async function notifyLocal(doc, beforeIds) {
  if (!pushEnabled()) return;
  let subs = loadSubs();
  if (!subs.length) return;
  const vapid = {
    publicKey: config.vapidPublicKey,
    privateKey: config.vapidPrivateKey,
    subject: config.vapidSubject,
  };
  const deliver = async (payload) => {
    const { expired } = await broadcast(subs, payload, vapid);
    if (expired.length) {
      subs = subs.filter((s) => !expired.includes(s.endpoint));
      saveSubs(subs);
    }
  };
  // ① 状态翻转
  try {
    const r = await fetch(`${config.statusBase}/api/v2/summary.json`);
    if (r.ok) {
      const snap = statusSnapshot(await r.json());
      const prev = loadStatusSnap();
      saveStatusSnap(snap);
      for (const c of diffStatus(prev, snap)) await deliver(statusPayload(c));
    }
  } catch {
    /* 状态拉取失败不影响其余 */
  }
  // ② 新增事件
  const fresh = notifiableEvents((doc.events || []).filter((e) => !beforeIds.has(e.id)));
  for (const e of fresh) await deliver(eventPayload(e));
}

export async function runOnce() {
  const startedAt = new Date().toISOString();
  const before = loadDoc();
  const beforeIds = new Set((before.events || []).map((e) => e.id));
  const { doc, stats } = await runPipeline(before);
  saveDoc(doc);
  try {
    await notifyLocal(doc, beforeIds);
  } catch (e) {
    console.error('[poller] notify failed:', e);
  }
  lastRun = { started_at: startedAt, finished_at: new Date().toISOString(), ...stats };
  console.log(
    `[poller] mode=${stats.mode} fetched=${stats.fetched} new=${stats.added} total=${stats.total}` +
      (stats.errors ? ` errors=${stats.errors.length}` : '')
  );
  return lastRun;
}

export function getLastRun() {
  return lastRun;
}

export function startPolling() {
  runOnce().catch((e) => console.error('[poller] initial run failed:', e));
  timer = setInterval(() => {
    runOnce().catch((e) => console.error('[poller] run failed:', e));
  }, config.pollIntervalSeconds * 1000);
  timer.unref?.();
  return timer;
}

export function stopPolling() {
  if (timer) clearInterval(timer);
  timer = null;
}
