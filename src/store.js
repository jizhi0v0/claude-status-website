// 服务端持久化:data/events.json 存 { since, events }。
// since = 每个账户已见过的最大 tweet id,用于 X API 增量抓取(省钱)。
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

function ensureDir(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

function sortEvents(events) {
  // 按"最近活跃"排序:迟到的跟帖会把整条 thread 顶上来
  return [...events].sort(
    (a, b) =>
      new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at)
  );
}

export function loadDoc() {
  try {
    const data = JSON.parse(fs.readFileSync(config.dataFile, 'utf8'));
    return {
      since: data.since && typeof data.since === 'object' ? data.since : {},
      events: Array.isArray(data.events) ? data.events : [],
      userIds: data.userIds && typeof data.userIds === 'object' ? data.userIds : {},
    };
  } catch {
    return { since: {}, events: [], userIds: {} };
  }
}

export function saveDoc(doc) {
  ensureDir(config.dataFile);
  const out = {
    updated_at: new Date().toISOString(),
    since: doc.since || {},
    userIds: doc.userIds || {},
    events: sortEvents(doc.events || []),
  };
  fs.writeFileSync(config.dataFile, JSON.stringify(out, null, 2));
  return out;
}

// server.js 用:只读事件
export function loadEvents() {
  return sortEvents(loadDoc().events);
}

// ---------- Web Push:本地订阅 + 状态快照(Cloudflare 上换成 KV)----------
function sidecar(name) {
  return path.join(path.dirname(config.dataFile), name);
}
function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}
function writeJson(file, data) {
  ensureDir(file);
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

export function loadSubs() {
  const v = readJson(sidecar('push-subs.json'), []);
  return Array.isArray(v) ? v : [];
}
export function saveSubs(subs) {
  writeJson(sidecar('push-subs.json'), subs);
}
export function loadStatusSnap() {
  return readJson(sidecar('status-snap.json'), null);
}
export function saveStatusSnap(snap) {
  writeJson(sidecar('status-snap.json'), snap);
}
