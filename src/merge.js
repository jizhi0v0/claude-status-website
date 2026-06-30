// 事件合并的统一逻辑。被两处复用:
//   1) pipeline 自动判重(absorbGroupIntoEvent):把新抓到的分组并入已有事件
//   2) 手动 merge 工具(mergeEventsById):把若干已有事件并进一条
// 合并语义一致:并集 tweet_ids/conversation_ids/accounts,拼接正文,保留主条的分类与标题。

const uniq = (a) => [...new Set(a)];

// 把一个新分组 g(含 g.tweets)并入已有事件 existing(就地修改)。
// 不重新分类:existing 视为权威主条,跨账户的同一事件内容相同。
export function absorbGroupIntoEvent(existing, g) {
  const have = new Set(existing.tweet_ids || [existing.id]);
  const fresh = (g.tweets || []).filter((t) => !have.has(t.id));
  existing.tweet_ids = uniq([...(existing.tweet_ids || [existing.id]), ...(g.tweet_ids || [])]);
  existing.thread_count = existing.tweet_ids.length;
  existing.conversation_ids = uniq([...(existing.conversation_ids || []), ...(g.conversation_ids || [])]);
  existing.accounts = uniq([...(existing.accounts || [existing.account]), ...(g.accounts || [])]);
  if (fresh.length) {
    existing.text = [existing.text, ...fresh.map((t) => `—— @${t.account} ——\n${t.text}`)].join('\n\n');
  }
  const times = (g.tweets || []).map((t) => new Date(t.created_at || 0).getTime());
  const maxT = Math.max(
    new Date(existing.updated_at || existing.created_at || 0).getTime(),
    ...(times.length ? times : [0])
  );
  existing.updated_at = new Date(maxT).toISOString();
  return existing;
}

// 把 otherIds 的整条事件并入 primaryId,返回去重+按时间倒序后的新数组。
export function mergeEventsById(events, primaryId, otherIds) {
  const primary = events.find((e) => e.id === primaryId);
  if (!primary) throw new Error(`primary 事件不存在: ${primaryId}`);
  for (const id of otherIds) {
    const o = events.find((x) => x.id === id);
    if (!o) throw new Error(`待合并事件不存在: ${id}`);
    primary.accounts = uniq([...(primary.accounts || [primary.account]), ...(o.accounts || [o.account])]);
    primary.tweet_ids = uniq([...(primary.tweet_ids || [primary.id]), ...(o.tweet_ids || [o.id])]);
    primary.conversation_ids = uniq([...(primary.conversation_ids || []), ...(o.conversation_ids || [])]);
    primary.text = [primary.text, `—— @${o.account} ——`, o.text].join('\n\n');
    primary.created_at =
      new Date(primary.created_at) < new Date(o.created_at) ? primary.created_at : o.created_at;
    primary.updated_at =
      new Date(primary.updated_at || primary.created_at) > new Date(o.updated_at || o.created_at)
        ? primary.updated_at || primary.created_at
        : o.updated_at || o.created_at;
  }
  primary.thread_count = (primary.tweet_ids || []).length;
  const drop = new Set(otherIds);
  return events
    .filter((e) => !drop.has(e.id))
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}
