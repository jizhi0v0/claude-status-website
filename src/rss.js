// 运行时无关的 RSS 2.0 生成。worker.js 和 server.js 都调它。
// 数据来自已分类的 events（KV 或 data/events.json），只读，不产生抓取/分类费用。

const xml = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const CAT_LABEL = {
  zh: { reset: '额度重置', new_model: '新模型', new_feature: '新功能', news: '动态', other: '其它' },
  en: { reset: 'Reset', new_model: 'New model', new_feature: 'New feature', news: 'News', other: 'Other' },
};

function rfc822(d) {
  const t = new Date(d || 0);
  return isNaN(t) ? new Date(0).toUTCString() : t.toUTCString();
}

// buildRss(events, { lang, base, type, title, link })
// - events: 事件数组（已按时间倒序更佳）
// - lang: 'zh' | 'en'（标题/摘要语言；默认 zh）
// - base: 站点根 URL（用于 channel link / atom:self），可空
// - type: 仅含某分类；不传则排除 other/news（与看板一致）
export function buildRss(events = [], { lang = 'zh', base = '', type = '' } = {}) {
  const L = lang === 'en' ? 'en' : 'zh';
  let list = Array.isArray(events) ? events : [];
  if (type) list = list.filter((e) => e.category === type);
  else list = list.filter((e) => e.category !== 'other' && e.category !== 'news');
  // 防御性排序:始终新→旧,不依赖传入顺序
  list = [...list].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

  const pick = (zh, en) => (L === 'zh' ? zh || en : en || zh);
  const channelTitle = L === 'zh' ? 'Claude 状态站 · 动态' : 'Claude Status · Feed';
  const channelDesc =
    L === 'zh'
      ? '官方账户的额度重置 / 新模型 / 新功能更新'
      : 'Resets / new models / new features from official accounts';
  const siteLink = base || 'https://example.com'; // 调用方(worker/server)总会传 base=请求 origin
  const selfLink = `${siteLink.replace(/\/$/, '')}/feed.xml?lang=${L}${type ? `&type=${type}` : ''}`;
  const lastBuild = rfc822(
    list.reduce((m, e) => Math.max(m, new Date(e.updated_at || e.created_at || 0).getTime()), 0) ||
      Date.now()
  );

  const items = list
    .map((e) => {
      const title = pick(e.title_zh, e.title_en) || CAT_LABEL[L][e.category] || e.category;
      const summary = pick(e.summary_zh, e.summary_en) || '';
      const catLabel = CAT_LABEL[L][e.category] || e.category;
      const link = e.url || siteLink;
      return [
        '    <item>',
        `      <title>${xml(`[${catLabel}] ${title}`)}</title>`,
        `      <link>${xml(link)}</link>`,
        `      <guid isPermaLink="false">${xml(e.id)}</guid>`,
        `      <pubDate>${rfc822(e.created_at || e.updated_at)}</pubDate>`,
        `      <category>${xml(e.category)}</category>`,
        `      <description>${xml(summary)}</description>`,
        '    </item>',
      ].join('\n');
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${xml(channelTitle)}</title>
    <link>${xml(siteLink)}</link>
    <atom:link href="${xml(selfLink)}" rel="self" type="application/rss+xml"/>
    <description>${xml(channelDesc)}</description>
    <language>${L === 'zh' ? 'zh-CN' : 'en'}</language>
    <lastBuildDate>${lastBuild}</lastBuildDate>
${items}
  </channel>
</rss>
`;
}
