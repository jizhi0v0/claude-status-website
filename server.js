// 极简 HTTP 服务：托管 public/ 静态文件 + /api/* JSON 接口。零 web 框架依赖。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config, llmEnabled, xEnabled, pushEnabled } from './config.js';
import { getStatus } from './src/statusProxy.js';
import { loadEvents, loadSubs, saveSubs } from './src/store.js';
import { startPolling, runOnce, getLastRun } from './src/poller.js';
import { CATEGORIES } from './src/classify.js';
import { buildRss } from './src/rss.js';
import { broadcast, isValidSubscription, MAX_SUBS } from './src/notify.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const MAX_BODY_BYTES = 16 * 1024; // POST body 上限,防内存耗尽(订阅体只有几百字节)
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null); // 超限:丢弃
        req.destroy();
        return;
      }
      data += c;
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/') rel = '/index.html';
  // 防目录穿越
  const filePath = path.normalize(path.join(config.publicDir, rel));
  if (!filePath.startsWith(config.publicDir)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  try {
    if (p === '/api/health') {
      return sendJSON(res, 200, {
        ok: true,
        time: new Date().toISOString(),
        x_enabled: xEnabled(),
        llm_enabled: llmEnabled(),
        classify_mode: config.classifyMode,
        provider: config.classifierProvider,
        model: config.classifierModel,
        accounts: config.xAccounts,
        last_poll: getLastRun(),
      });
    }

    if (p === '/api/status') {
      const status = await getStatus({ force: url.searchParams.get('force') === '1' });
      return sendJSON(res, 200, status);
    }

    if (p === '/api/events') {
      const type = url.searchParams.get('type');
      let events = loadEvents();
      if (type && CATEGORIES.includes(type)) {
        events = events.filter((e) => e.category === type);
      }
      return sendJSON(res, 200, {
        updated_at: new Date().toISOString(),
        count: events.length,
        events,
      });
    }

    if ((p === '/feed.xml' || p === '/rss.xml') && req.method === 'GET') {
      const xmlBody = buildRss(loadEvents(), {
        lang: url.searchParams.get('lang') || 'zh',
        type: url.searchParams.get('type') || '',
        base: url.origin,
      });
      res.writeHead(200, {
        'content-type': 'application/rss+xml; charset=utf-8',
        'cache-control': 'public, max-age=300',
      });
      return res.end(xmlBody);
    }

    if (p === '/api/refresh' && req.method === 'POST') {
      // 触发抓取会产生 X/Anthropic 费用 —— 设了 REFRESH_TOKEN 就必须带对。
      if (config.refreshToken) {
        // 只收 header,不收 ?token=(避免 token 落进访问日志 / 浏览器记录 / Referer)
        const tok = req.headers['x-refresh-token'];
        if (tok !== config.refreshToken) {
          return sendJSON(res, 401, { ok: false, error: 'unauthorized' });
        }
      }
      const result = await runOnce();
      return sendJSON(res, 200, { ok: true, result });
    }

    // ---------- Web Push ----------
    if (p === '/api/push/config') {
      return sendJSON(res, 200, { enabled: pushEnabled(), publicKey: config.vapidPublicKey });
    }
    if (p === '/api/push/subscribe' && req.method === 'POST') {
      const sub = await readBody(req);
      if (!(await isValidSubscription(sub)))
        return sendJSON(res, 400, { ok: false, error: 'invalid subscription' });
      const subs = loadSubs();
      if (!subs.some((s) => s.endpoint === sub.endpoint)) {
        if (subs.length >= MAX_SUBS)
          return sendJSON(res, 507, { ok: false, error: 'subscriber limit reached' });
        subs.push({ endpoint: sub.endpoint, keys: sub.keys, created_at: new Date().toISOString() });
        saveSubs(subs);
      }
      return sendJSON(res, 200, { ok: true, count: subs.length });
    }
    if (p === '/api/push/unsubscribe' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body?.endpoint) return sendJSON(res, 400, { ok: false, error: 'missing endpoint' });
      const subs = loadSubs().filter((s) => s.endpoint !== body.endpoint);
      saveSubs(subs);
      return sendJSON(res, 200, { ok: true, count: subs.length });
    }
    if (p === '/api/push/test' && req.method === 'POST') {
      // 失败关闭:没设 REFRESH_TOKEN 就直接禁用这个调试端点
      if (!config.refreshToken || req.headers['x-refresh-token'] !== config.refreshToken)
        return sendJSON(res, 401, { ok: false, error: 'unauthorized' });
      if (!pushEnabled()) return sendJSON(res, 503, { ok: false, error: 'push not configured' });
      const subs = loadSubs();
      const { sent, expired } = await broadcast(
        subs,
        { kind: 'test', title: '🔔 测试通知 · Test', body: '通知通道已打通 · Push works', tag: 'test', url: '/' },
        { publicKey: config.vapidPublicKey, privateKey: config.vapidPrivateKey, subject: config.vapidSubject }
      );
      if (expired.length) saveSubs(subs.filter((s) => !expired.includes(s.endpoint)));
      return sendJSON(res, 200, { ok: true, sent, expired: expired.length });
    }

    // 静态资源
    if (req.method === 'GET') {
      return serveStatic(req, res, p);
    }

    sendJSON(res, 405, { ok: false, error: 'method not allowed' });
  } catch (err) {
    console.error('[server] error:', err);
    sendJSON(res, 500, { ok: false, error: String(err?.message || err) });
  }
});

server.listen(config.port, () => {
  console.log(`\n  Claude 状态站 running → http://localhost:${config.port}`);
  console.log(`  X 抓取: ${xEnabled() ? 'X API (' + config.xAccounts.join(', ') + ')' : 'fixtures (无 token)'}`);
  console.log(`  分类:   ${llmEnabled() ? config.classifierProvider + ' (' + config.classifierModel + ')' : 'rules (无 key)'}`);
  console.log(`  轮询:   每 ${config.pollIntervalSeconds}s\n`);
  startPolling();
});
