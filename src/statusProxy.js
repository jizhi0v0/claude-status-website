// 代理 + 缓存 status.claude.com 的 Statuspage summary，做 "Claude down" 判断。
import { config } from '../config.js';

let cache = { at: 0, data: null };
const TTL_MS = 30_000;

const INDICATOR_LEVEL = { none: 0, maintenance: 1, minor: 2, major: 3, critical: 4 };

function isDown(summary) {
  const indicator = summary?.status?.indicator || 'none';
  if (INDICATOR_LEVEL[indicator] >= 3) return true; // major / critical
  const comps = summary?.components || [];
  return comps.some(
    (c) =>
      c.status === 'major_outage' ||
      c.status === 'partial_outage'
  );
}

function shape(summary) {
  return {
    indicator: summary?.status?.indicator || 'unknown',
    description: summary?.status?.description || 'Unknown',
    down: isDown(summary),
    updated_at: summary?.page?.updated_at || null,
    page_url: summary?.page?.url || config.statusBase,
    components: (summary?.components || [])
      .filter((c) => !c.group) // 只取顶层组件
      .map((c) => ({ name: c.name, status: c.status })),
    incidents: (summary?.incidents || []).map((i) => ({
      id: i.id,
      name: i.name,
      status: i.status,
      impact: i.impact,
      created_at: i.created_at,
      updated_at: i.updated_at,
      shortlink: i.shortlink,
      latest:
        (i.incident_updates && i.incident_updates[0] && i.incident_updates[0].body) ||
        '',
    })),
    scheduled: (summary?.scheduled_maintenances || []).map((m) => ({
      id: m.id,
      name: m.name,
      status: m.status,
      scheduled_for: m.scheduled_for,
      scheduled_until: m.scheduled_until,
    })),
  };
}

export async function getStatus({ force = false } = {}) {
  const now = Date.now();
  if (!force && cache.data && now - cache.at < TTL_MS) return cache.data;
  try {
    const res = await fetch(`${config.statusBase}/api/v2/summary.json`, {
      headers: { 'user-agent': 'claude-status-website/0.1' },
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const summary = await res.json();
    const data = { ...shape(summary), ok: true, fetched_at: new Date().toISOString() };
    cache = { at: now, data };
    return data;
  } catch (err) {
    // 拉取失败时返回上次缓存（如有），否则返回 error 占位。
    if (cache.data) return { ...cache.data, stale: true };
    return {
      ok: false,
      error: String(err),
      indicator: 'unknown',
      description: 'Status unavailable',
      down: false,
      components: [],
      incidents: [],
      scheduled: [],
      fetched_at: new Date().toISOString(),
    };
  }
}
