// 手动合并事件:  npm run merge -- <主id> <被并id> [更多被并id...]
// 直接编辑线上 KV 的 doc(读 -> 合并 -> 写回),不触发抓取/分类,零 X/LLM 费用。
// 主条保留其分类/标题,吸收其余事件的 tweet_ids / 账户 / 正文。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeEventsById } from '../src/merge.js';

const [primaryId, ...otherIds] = process.argv.slice(2);
if (!primaryId || otherIds.length === 0) {
  console.error('用法: npm run merge -- <主id> <被并id> [更多被并id...]');
  process.exit(1);
}

const KV = ['kv', 'key', 'get', 'doc', '--binding', 'STATUS_KV', '--remote'];
const wrangler = (args) => execFileSync('npx', ['wrangler', ...args], { encoding: 'utf8' });

console.log('读取 KV doc...');
const doc = JSON.parse(wrangler(KV));
const before = doc.events.length;

doc.events = mergeEventsById(doc.events, primaryId, otherIds);
doc.updated_at = new Date().toISOString();

const tmp = path.join(os.tmpdir(), 'kv-merge.json');
fs.writeFileSync(tmp, JSON.stringify(doc));
wrangler(['kv', 'key', 'put', 'doc', '--path', tmp, '--binding', 'STATUS_KV', '--remote']);

console.log(`合并完成: ${before} -> ${doc.events.length} 条。`);
console.log(`主条 ${primaryId} 已吸收: ${otherIds.join(', ')}`);
