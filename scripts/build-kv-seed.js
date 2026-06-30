// 从 data/events.json 生成 data/kv-seed.json（KV key `doc` 的值：{updated_at, since, events}）。
// 之后用 `npx wrangler kv key put doc --path data/kv-seed.json --binding STATUS_KV --remote` 灌进 KV。
// 由 `npm run cf:seed` 调用。
import fs from 'node:fs';

const d = JSON.parse(fs.readFileSync('data/events.json', 'utf8'));
const events = [...(d.events || [])].sort(
  (a, b) => new Date(b.created_at) - new Date(a.created_at)
);
const doc = { updated_at: new Date().toISOString(), since: d.since || {}, events };
fs.writeFileSync('data/kv-seed.json', JSON.stringify(doc));
console.log(`wrote data/kv-seed.json (${events.length} events, since=${JSON.stringify(doc.since)})`);
