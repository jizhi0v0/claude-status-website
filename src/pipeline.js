// 运行时无关的核心流水线:抓推文 -> 跳过已分类 -> 分类新推 -> 合并 + 更新 since。
// Node poller 和 Cloudflare worker 都调它,只是存储 I/O 各自接。
import { fetchTweets } from './fetchTweets.js';
import { classify, findDuplicate } from './classify.js';
import { absorbGroupIntoEvent } from './merge.js';
import { llmEnabled } from '../config.js';

// 跨账户/跨 thread 的同一事件,groupByThread 关联不到。用 LLM 在「同分类 + ±3 天」的
// 最近事件里判重,只有高置信(≥0.9)才返回要并入的目标事件;否则返回 null(=当新事件)。
const DEDUP_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const DEDUP_MIN_CONFIDENCE = 0.9;
async function findDupTarget(g, cls, events) {
  if (!llmEnabled()) return null;
  const t = new Date(g.created_at).getTime();
  const pool = events
    .filter(
      (e) =>
        e.category === cls.category &&
        Math.abs(new Date(e.created_at).getTime() - t) <= DEDUP_WINDOW_MS
    )
    .slice(0, 12);
  if (pool.length === 0) return null;
  const r = await findDuplicate(
    { account: g.account, created_at: g.created_at, title_en: cls.title_en, text: g.text },
    pool.map((e) => ({
      id: e.id,
      account: (e.accounts || [e.account]).join(','),
      created_at: e.created_at,
      title_en: e.title_en,
      text: e.text,
    }))
  );
  if (r && r.duplicate_of && r.confidence >= DEDUP_MIN_CONFIDENCE) {
    return pool.find((e) => e.id === r.duplicate_of) || null;
  }
  return null;
}

// 按 id 去重合并
export function mergeEvents(existing, incoming) {
  const byId = new Map(existing.map((e) => [e.id, e]));
  let added = 0;
  for (const ev of incoming) {
    if (!byId.has(ev.id)) {
      byId.set(ev.id, ev);
      added++;
    }
  }
  return { merged: [...byId.values()], added };
}

// 数字型 tweet id(snowflake)取较大;非数字回退。
export function maxTweetId(a, b) {
  try {
    if (a == null) return b;
    if (b == null) return a;
    return BigInt(a) >= BigInt(b) ? a : b;
  } catch {
    return a ?? b;
  }
}

// 按"引用图"分组:同 conversation_id,或互相 quote/reply(且都在监控集内)的推,
// 合成一个"帖子"。这样跨账户、跨 thread 的同一次官宣会并成一条卡。
export function groupByThread(tweets) {
  const ids = new Set(tweets.map((t) => t.id));
  const parent = new Map(tweets.map((t) => [t.id, t.id]));
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  // 1) 同 conversation_id 相连
  const convAnchor = new Map();
  for (const t of tweets) {
    const c = t.conversation_id || t.id;
    if (convAnchor.has(c)) union(t.id, convAnchor.get(c));
    else convAnchor.set(c, t.id);
  }
  // 2) quote / replied_to 指向监控集内的推 -> 相连
  for (const t of tweets) {
    for (const r of t.refs || []) {
      if (ids.has(r.id)) union(t.id, r.id);
    }
  }

  const comps = new Map();
  for (const t of tweets) {
    const root = find(t.id);
    if (!comps.has(root)) comps.set(root, []);
    comps.get(root).push(t);
  }

  const groups = [];
  for (const arr of comps.values()) {
    arr.sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0)); // 时间升序
    const origin = arr[0]; // 最早一条 = 整件事的源头(锚点)
    const last = arr[arr.length - 1];
    groups.push({
      id: origin.id, // 事件 id = 源头推 id(跨 thread 时仍稳定)
      account: origin.account,
      accounts: [...new Set(arr.map((t) => t.account))],
      conversation_ids: [...new Set(arr.map((t) => t.conversation_id || t.id))],
      created_at: origin.created_at,
      updated_at: last.created_at,
      url: origin.url,
      text: arr.map((t) => t.text).join('\n\n'),
      tweet_ids: arr.map((t) => t.id),
      tweets: arr,
      sample: arr.some((t) => t.sample),
      source: origin.source,
    });
  }
  return groups;
}

function latestAt(tweets, fallback) {
  let m = fallback ? new Date(fallback).getTime() : 0;
  for (const t of tweets) {
    const x = new Date(t.created_at || 0).getTime();
    if (x > m) m = x;
  }
  return new Date(m).toISOString();
}

// doc = { since: {account:id}, events: [] } -> { doc, stats }
export async function runPipeline(doc = {}) {
  const since = { ...(doc.since || {}) };
  const events = doc.events || [];
  const userIds = { ...(doc.userIds || {}) };

  const { tweets, mode, errors, userIds: freshIds } = await fetchTweets({ since, userIds });
  Object.assign(userIds, freshIds || {}); // 把首次查到的 id 缓存下来

  // 推进 since:用所有抓到的真实推(与分组无关;fixtures 的 id 非数字会被跳过)
  for (const tw of tweets) {
    if (tw.source === 'x') since[tw.account] = maxTweetId(since[tw.account], tw.id);
  }

  // 按引用图分组后再分类 —— 一个"帖子"(可跨 thread/账户)= 一张卡 = 一次(LLM)总结
  const groups = groupByThread(tweets);

  const overlaps = (a = [], b = []) => {
    const s = new Set(a);
    return b.some((x) => s.has(x));
  };
  // 迟到的推:命中已有事件的 conversation_id 或 tweet_id 就并进去
  const matchExisting = (g) =>
    events.find(
      (e) =>
        e.id === g.id ||
        overlaps(e.conversation_ids || [e.id], g.conversation_ids) ||
        overlaps(e.tweet_ids || [e.id], g.tweet_ids)
    );

  let added = 0;
  let updated = 0;
  for (const g of groups) {
    const existing = matchExisting(g);
    if (existing) {
      const have = new Set(existing.tweet_ids || [existing.id]);
      const fresh = g.tweets.filter((t) => !have.has(t.id));
      if (fresh.length === 0) continue; // 没有新内容,跳过
      const combinedText = [existing.text, ...fresh.map((t) => t.text)].join('\n\n');
      const cls = await classify({
        account: existing.account,
        text: combinedText,
        created_at: existing.created_at,
      });
      Object.assign(existing, {
        text: combinedText,
        tweet_ids: [...have, ...fresh.map((t) => t.id)],
        thread_count: have.size + fresh.length,
        conversation_ids: [...new Set([...(existing.conversation_ids || []), ...g.conversation_ids])],
        accounts: [...new Set([...(existing.accounts || [existing.account]), ...g.accounts])],
        updated_at: latestAt(fresh, existing.updated_at || existing.created_at),
        ...cls, // 类别 / 范围 / 摘要随新信息更新
      });
      updated++;
    } else {
      const cls = await classify({ account: g.account, text: g.text, created_at: g.created_at });
      // 线程关联不到时,再用 LLM 判是否同一则官宣(跨账户/跨 thread);命中就并入,不新建卡。
      const dupTarget = await findDupTarget(g, cls, events);
      if (dupTarget) {
        absorbGroupIntoEvent(dupTarget, g);
        updated++;
      } else {
        events.push({
          id: g.id,
          account: g.account,
          accounts: g.accounts,
          conversation_ids: g.conversation_ids,
          url: g.url,
          created_at: g.created_at,
          updated_at: g.updated_at,
          text: g.text,
          thread_count: g.tweet_ids.length,
          tweet_ids: g.tweet_ids,
          sample: g.sample,
          source: g.source || mode,
          ...cls,
        });
        added++;
      }
    }
  }

  return {
    doc: { since, events, userIds },
    stats: {
      mode,
      fetched: tweets.length,
      threads: groups.length,
      added,
      updated,
      total: events.length,
      errors,
    },
  };
}
