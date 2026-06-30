// 抓取官方账户推文。有 X_BEARER_TOKEN 走 X API v2(增量),否则用 fixtures。
import { config, xEnabled } from '../config.js';

async function loadFixtures() {
  // 只在无 token 的本地开发用;懒加载 fs 以便 Worker 运行时不报错。
  const fs = await import('node:fs');
  try {
    const data = JSON.parse(fs.readFileSync(config.fixturesFile, 'utf8'));
    return (data.tweets || []).map((t) => ({ ...t, source: 'fixture' }));
  } catch {
    return [];
  }
}

const API = 'https://api.twitter.com/2';

async function xGet(pathname, params = {}) {
  const url = new URL(`${API}${pathname}`);
  for (const [k, v] of Object.entries(params)) {
    if (v != null && v !== '') url.searchParams.set(k, v);
  }
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${config.xBearerToken}` },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`X API ${res.status} on ${pathname}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

// id 解析:优先用传入的缓存(来自 KV / events.json),没有才查 X API。
// username -> id 永不变,缓存后高频轮询就不会每次都白打一次 user 查询请求。
async function getUserId(username, cache) {
  if (cache[username]) return cache[username];
  const data = await xGet(`/users/by/username/${username}`);
  const id = data?.data?.id;
  if (!id) throw new Error(`no user id for @${username}`);
  cache[username] = id;
  return id;
}

async function fetchAccountTweets(username, sinceId, cache) {
  const id = await getUserId(username, cache);
  const data = await xGet(`/users/${id}/tweets`, {
    max_results: String(config.xMaxResults),
    'tweet.fields': 'created_at,conversation_id,referenced_tweets',
    exclude: 'replies,retweets',
    since_id: sinceId, // 只取上次之后的新推 —— 按量付费下这是省钱关键
  });
  return (data?.data || []).map((tw) => ({
    id: tw.id,
    account: username,
    text: tw.text,
    created_at: tw.created_at,
    conversation_id: tw.conversation_id || tw.id, // 同一 thread 共享此 id
    refs: tw.referenced_tweets || [], // quoted / replied_to —— 跨 thread 串联
    url: `https://x.com/${username}/status/${tw.id}`,
    sample: false,
    source: 'x',
  }));
}

// fetchTweets({ since, userIds }) -> { tweets, mode, userIds }
// since = { account: lastSeenId };userIds = { account: numericId }(缓存,会原样回传+补全)。
export async function fetchTweets({ since = {}, userIds = {} } = {}) {
  const ids = { ...userIds }; // 不改调用方的对象;补全后随返回值带出
  if (!xEnabled()) {
    return { tweets: await loadFixtures(), mode: 'fixtures', userIds: ids };
  }
  const all = [];
  const errors = [];
  for (const username of config.xAccounts) {
    try {
      const tweets = await fetchAccountTweets(username, since[username], ids);
      all.push(...tweets);
    } catch (err) {
      errors.push(`@${username}: ${err.message}`);
    }
  }
  if (all.length === 0 && errors.length === config.xAccounts.length) {
    // 全部账户都失败时回退 fixtures,至少页面有内容
    return { tweets: await loadFixtures(), mode: 'fixtures(x-failed)', errors, userIds: ids };
  }
  return { tweets: all, mode: 'x', errors: errors.length ? errors : undefined, userIds: ids };
}
