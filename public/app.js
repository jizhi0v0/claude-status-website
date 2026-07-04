// 前端逻辑：拉 /api/status + /api/events，渲染，中英切换。
const I18N = {
  zh: {
    title: 'Claude 状态站',
    official: '官方状态页 ↗',
    components: '服务组件',
    comp_ok: '全部正常',
    comp_issue: '部分异常',
    incidents: '进行中的事件',
    feed: '官方动态',
    f_all: '全部',
    f_reset: '额度重置',
    f_model: '新模型',
    f_feature: '新功能',
    f_news: '新闻',
    datasrc: '状态来自 status.claude.com，动态来自官方 X 账户',
    disclaimer: '非官方站点，与 Anthropic 无关联',
    meta_desc:
      '实时监测 Claude、Claude API、Claude Code 等服务是否正常，并汇总官方 X 动态：新模型、新功能、额度重置。非官方状态站。',
    allgood: 'Claude 一切正常',
    down: 'Claude 出现故障',
    warn: 'Claude 部分降级',
    unknown: '状态未知',
    sample: '示例数据',
    empty: '暂无内容',
    scope: '范围',
    affected: '影响',
    coverage: '覆盖',
    type: '类型',
    model: '模型',
    scope_all_users: '全部用户',
    scope_partial: '部分用户',
    scope_unknown: '未知',
    rt_goodwill: '主动赠送',
    rt_incident: '故障补偿',
    rt_scheduled: '计划内',
    rt_unknown: '未知',
    viewtweet: '来源 ↗',
    source: '来源',
    new: 'NEW',
    updated: '更新于',
    classifiedby: '分类',
    notify_enable: '开启通知',
    notify_disable: '关闭通知',
    notify_on: '通知已开启 ✓',
    notify_off: '已关闭通知',
    notify_ios: '在 Safari 里点「分享 ↑ → 添加到主屏幕」，从主屏打开本站后即可开启通知。',
    notify_blocked: '通知权限已被拒绝，请到系统/浏览器设置里允许后重试。',
    notify_unsupported: '当前浏览器不支持网页通知。',
    notify_error: '订阅失败，请稍后重试。',
  },
  en: {
    title: 'Claude Status',
    official: 'Official status ↗',
    components: 'Components',
    comp_ok: 'All operational',
    comp_issue: 'Issues detected',
    incidents: 'Active incidents',
    feed: 'Official updates',
    f_all: 'All',
    f_reset: 'Resets',
    f_model: 'New models',
    f_feature: 'Features',
    f_news: 'News',
    datasrc: 'Status from status.claude.com · updates from official X accounts',
    disclaimer: 'Unofficial site, not affiliated with Anthropic',
    meta_desc:
      'Live status for Claude, the Claude API and Claude Code, plus classified official X updates: new models, features and usage resets. Unofficial.',
    allgood: 'All Systems Operational',
    down: 'Claude is down',
    warn: 'Partial degradation',
    unknown: 'Status unknown',
    sample: 'sample data',
    empty: 'Nothing here yet',
    scope: 'Scope',
    affected: 'Affected',
    coverage: 'Covers',
    type: 'Type',
    model: 'Model',
    scope_all_users: 'all users',
    scope_partial: 'some users',
    scope_unknown: 'unknown',
    rt_goodwill: 'goodwill',
    rt_incident: 'incident',
    rt_scheduled: 'scheduled',
    rt_unknown: 'unknown',
    viewtweet: 'Source ↗',
    source: 'Source',
    new: 'NEW',
    updated: 'Updated',
    classifiedby: 'via',
    notify_enable: 'Enable alerts',
    notify_disable: 'Turn off alerts',
    notify_on: 'Alerts on ✓',
    notify_off: 'Alerts off',
    notify_ios: 'In Safari, tap Share ↑ → Add to Home Screen, then open the site from the Home Screen to enable alerts.',
    notify_blocked: 'Notifications are blocked — allow them in your browser/system settings, then retry.',
    notify_unsupported: 'This browser does not support web notifications.',
    notify_error: 'Subscription failed, please try again.',
  },
};

let lang = localStorage.getItem('lang') || 'zh';
let activeCat = 'all';
let lastStatus = null;
let lastEvents = [];

const t = (k) => (I18N[lang] && I18N[lang][k]) || k;

function applyStaticI18n() {
  document.documentElement.lang = lang;
  document.title = t('title'); // 浏览器标签页标题也跟随中/EN，不再双语并列
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.getAttribute('data-i18n'));
  });
  document.querySelectorAll('.lang-toggle button').forEach((b) => {
    b.classList.toggle('active', b.dataset.lang === lang);
  });
  const rss = document.getElementById('rssLink');
  if (rss) rss.href = `/feed.xml?lang=${lang}`;
  // meta description 跟随语言（利于会执行 JS 的搜索引擎）
  const desc = document.querySelector('meta[name="description"]');
  if (desc) desc.setAttribute('content', t('meta_desc'));
  updateNotifyLabel();
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return d.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

// ---------- Banner ----------
function renderBanner(s) {
  const banner = document.getElementById('banner');
  const title = document.getElementById('bannerTitle');
  const sub = document.getElementById('bannerSub');
  banner.classList.remove('loading', 'ok', 'warn', 'down');

  let cls = 'ok';
  let label = t('allgood');
  if (!s || s.ok === false) {
    cls = 'loading';
    label = t('unknown');
  } else if (s.down) {
    cls = 'down';
    label = t('down');
  } else if (s.indicator && s.indicator !== 'none') {
    cls = 'warn';
    label = t('warn');
  }
  banner.classList.add(cls);
  title.textContent = label;
  sub.textContent = s ? s.description || '' : '';
  const link = document.getElementById('statusLink');
  if (s && s.page_url) link.href = s.page_url;
}

// ---------- Components ----------
function compRow(c) {
  const el = document.createElement('div');
  el.className = 'comp';
  el.innerHTML = `
    <span class="cdot ${c.status}"></span>
    <span class="cname" title="${escapeHtml(c.name)}">${escapeHtml(c.name)}</span>
    <span class="cstat">${c.status.replace(/_/g, ' ')}</span>`;
  return el;
}

function renderComponents(s) {
  const wrap = document.getElementById('components');
  wrap.innerHTML = '';
  const comps = (s && s.components) || [];
  if (!comps.length) {
    wrap.innerHTML = `<div class="empty">${t('empty')}</div>`;
    return;
  }

  // 一切正常 → 折叠成一行(点开可查看);有异常才默认展开并把异常排在前面。
  const bad = comps.filter((c) => c.status !== 'operational');
  const allGood = bad.length === 0;

  const details = document.createElement('details');
  details.className = 'comp-details';
  details.open = true; // 默认展开(异常时本来就展开,正常时也展开)

  const sev = bad.some((c) => c.status === 'major_outage')
    ? 'major_outage'
    : bad.some((c) => c.status === 'partial_outage')
      ? 'partial_outage'
      : 'degraded_performance';

  // summary 复用 .comp 的样式(字体/间距完全一致),只多一个展开标记。
  const summary = document.createElement('summary');
  summary.className = 'comp comp-summary';
  summary.innerHTML = allGood
    ? `<span class="cdot operational"></span>
       <span class="cname">${t('comp_ok')}</span>
       <span class="cstat">${comps.length}</span>
       <span class="ctgl" aria-hidden="true"></span>`
    : `<span class="cdot ${sev}"></span>
       <span class="cname">${t('comp_issue')}</span>
       <span class="cstat">${bad.length}/${comps.length}</span>
       <span class="ctgl" aria-hidden="true"></span>`;
  details.appendChild(summary);

  const list = document.createElement('div');
  list.className = 'components';
  const ordered = allGood
    ? comps
    : [...bad, ...comps.filter((c) => c.status === 'operational')];
  for (const c of ordered) list.appendChild(compRow(c));
  details.appendChild(list);

  wrap.appendChild(details);
}

// ---------- Incidents ----------
function renderIncidents(s) {
  const card = document.getElementById('incidentsCard');
  const wrap = document.getElementById('incidents');
  const items = [...((s && s.incidents) || []), ...((s && s.scheduled) || [])];
  if (!items.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  wrap.innerHTML = '';
  for (const i of s.incidents || []) {
    const el = document.createElement('div');
    el.className = 'incident';
    el.innerHTML = `
      <div class="iname">${escapeHtml(i.name)}</div>
      <div class="imeta">${escapeHtml(i.impact || '')} · ${escapeHtml(i.status || '')} · ${fmtDate(i.updated_at)}</div>
      ${i.latest ? `<div class="ibody">${escapeHtml(i.latest)}</div>` : ''}`;
    wrap.appendChild(el);
  }
  for (const m of s.scheduled || []) {
    const el = document.createElement('div');
    el.className = 'incident';
    el.innerHTML = `
      <div class="iname">🛠 ${escapeHtml(m.name)}</div>
      <div class="imeta">${escapeHtml(m.status || '')} · ${fmtDate(m.scheduled_for)}</div>`;
    wrap.appendChild(el);
  }
}

// ---------- Feed ----------
function renderFeed() {
  const wrap = document.getElementById('feed');
  let list = lastEvents.filter((e) => e.category !== 'other');
  if (activeCat !== 'all') list = list.filter((e) => e.category === activeCat);
  // 防御性排序:始终新→旧，不依赖后端/KV 的存储顺序（手动改 KV 也不会乱序）
  list.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  wrap.innerHTML = '';
  if (!list.length) {
    wrap.innerHTML = `<div class="empty">${t('empty')}</div>`;
    return;
  }
  // 按月分组，减少分割线数量
  const groups = groupByMonth(list);
  for (const g of groups) {
    const hdr = document.createElement('div');
    hdr.className = 'date-header';
    hdr.textContent = g.label;
    wrap.appendChild(hdr);
    const block = document.createElement('div');
    block.className = 'date-group';
    for (const e of g.events) block.appendChild(eventCard(e));
    wrap.appendChild(block);
  }
}

function groupByMonth(events) {
  const map = new Map();
  for (const e of events) {
    const d = new Date(e.created_at);
    if (isNaN(d)) continue;
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const label = d.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', {
      year: 'numeric',
      month: 'long',
    });
    if (!map.has(key)) map.set(key, { label, events: [] });
    map.get(key).events.push(e);
  }
  return [...map.values()];
}

function eventCard(e) {
  const el = document.createElement('div');
  el.className = 'event';
  const title = lang === 'zh' ? e.title_zh || e.title_en : e.title_en || e.title_zh;
  const summary =
    lang === 'zh' ? e.summary_zh || e.summary_en : e.summary_en || e.summary_zh;

  const catLabel = {
    reset: t('f_reset'),
    new_model: t('f_model'),
    new_feature: t('f_feature'),
    news: t('f_news'),
  }[e.category] || e.category;

  let meta = '';
  if (e.category === 'reset') {
    const chips = [];
    if (e.scope && e.scope !== 'not_applicable')
      chips.push(chip(t('scope'), t('scope_' + e.scope) || e.scope));
    if (e.affected) chips.push(chip(t('affected'), e.affected));
    if (e.coverage) chips.push(chip(t('coverage'), e.coverage));
    if (e.reset_type && e.reset_type !== 'not_applicable')
      chips.push(chip(t('type'), t('rt_' + e.reset_type) || e.reset_type));
    if (chips.length) meta = `<div class="event-meta">${chips.join('')}</div>`;
  } else if (e.category === 'new_model' && e.model_name) {
    meta = `<div class="event-meta">${chip(t('model'), e.model_name)}</div>`;
  }

  // 来源链接。单 source 时把标题本身做成外链(点击区域更大、更直接),底部不再重复;
  // 多 source(跨 thread 合并)时标题保持纯文本,底部合并成「来源 [1] [2]」角标。
  const urls = sourceUrls(e);
  const titleText = escapeHtml(title || '');
  const single = urls.length === 1 && title;

  const titleHtml = single
    ? `<a class="event-title" href="${escapeAttr(urls[0])}" target="_blank" rel="noopener">${titleText}<span class="title-arrow">↗</span></a>`
    : `<div class="event-title">${titleText}</div>`;

  let footLinks = '';
  if (!single && urls.length === 1) {
    // 单 source 但标题为空:退回单条「来源 ↗」
    footLinks = `<a href="${escapeAttr(urls[0])}" target="_blank" rel="noopener">${t('viewtweet')}</a>`;
  } else if (urls.length > 1) {
    // 多 source:一个「来源」标签 + 方括号角标 [1] [2] …
    const refs = urls
      .map(
        (u, i) =>
          `<a class="src-ref" href="${escapeAttr(u)}" target="_blank" rel="noopener">[${i + 1}]</a>`
      )
      .join('');
    footLinks = `<span class="src-group"><span class="src-label">${t('source')}</span>${refs}</span>`;
  }

  el.innerHTML = `
    <div class="event-head">
      ${isNew(e) ? `<span class="badge new">${t('new')}</span>` : ''}
      <span class="badge ${e.category}">${escapeHtml(catLabel)}</span>
      ${e.sample ? `<span class="badge sample">${t('sample')}</span>` : ''}
      <span class="event-acct">${(e.accounts && e.accounts.length ? e.accounts : [e.account]).map((a) => '@' + escapeHtml(a)).join(' · ')}</span>
      <span class="event-date">${fmtDate(e.created_at)}</span>
      ${
        e.updated_at &&
        new Date(e.updated_at) - new Date(e.created_at) > 60000 &&
        fmtDate(e.updated_at) !== fmtDate(e.created_at)
          ? `<span class="event-upd">↻ ${t('updated')} ${fmtDate(e.updated_at)}</span>`
          : ''
      }
    </div>
    <div class="event-body">
      ${titleHtml}
      <div class="event-summary">${escapeHtml(summary || '')}</div>
      ${meta}
      ${footLinks ? `<div class="event-foot">${footLinks}</div>` : ''}
    </div>`;
  return el;
}

function chip(label, val) {
  return `<span class="chip">${escapeHtml(label)}: <b>${escapeHtml(val)}</b></span>`;
}

// 「来源」指向各 thread 的根推。一张合并卡可能跨多个 conversation(每个是一条独立 thread / 一次
// 子官宣),给每个 conversation_id 出一个链接。数字 id 才换进 .../status/<id>(X 按 id 解析,
// 路径里的用户名不匹配也会自动跳到正确账号);非数字(fixtures/web 回填)退回原 url。
function sourceUrls(e) {
  const base = e.url || '';
  const ids = (e.conversation_ids && e.conversation_ids.length ? e.conversation_ids : [e.id])
    .map(String)
    .filter((id) => /^\d+$/.test(id));
  if (!ids.length || !/\/status\/\d+/.test(base)) return base ? [base] : [];
  const uniq = [...new Set(ids)].sort(); // 按 id 升序 = 时间顺序,稳定
  return uniq.map((id) => base.replace(/\/status\/\d+/, `/status/${id}`));
}

// 「NEW」标记:最近活跃(created/updated 取较新者)在窗口内就标。合并进新内容会让卡重新变 NEW,
// 正好让"老卡片来了新跟帖"也能被看到(相对查看时刻,过窗即自动消失)。
const NEW_WINDOW_MS = 48 * 60 * 60 * 1000;
function isNew(e) {
  const ts = new Date(e.updated_at || e.created_at).getTime();
  return Number.isFinite(ts) && Date.now() - ts < NEW_WINDOW_MS;
}

// ---------- utils ----------
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
  }[c]));
}
function escapeAttr(s) {
  return escapeHtml(s).replace(/'/g, '&#39;');
}

// ---------- data ----------
// status.claude.com 开放了 CORS,前端可直连;失败再退到自家 /api/status。
// 好处:纯静态托管(如 CF Pages)也能显示实时状态,无需后端。
const STATUS_DIRECT = 'https://status.claude.com/api/v2/summary.json';
const INDICATOR_LEVEL = { none: 0, maintenance: 1, minor: 2, major: 3, critical: 4 };

function shapeStatus(s) {
  const indicator = s?.status?.indicator || 'unknown';
  const comps = s?.components || [];
  const down =
    INDICATOR_LEVEL[indicator] >= 3 ||
    comps.some((c) => c.status === 'major_outage' || c.status === 'partial_outage');
  return {
    ok: true,
    indicator,
    description: s?.status?.description || '',
    down,
    page_url: s?.page?.url || 'https://status.claude.com',
    components: comps.filter((c) => !c.group).map((c) => ({ name: c.name, status: c.status })),
    incidents: (s?.incidents || []).map((i) => ({
      name: i.name,
      status: i.status,
      impact: i.impact,
      updated_at: i.updated_at,
      latest: (i.incident_updates && i.incident_updates[0] && i.incident_updates[0].body) || '',
    })),
    scheduled: (s?.scheduled_maintenances || []).map((m) => ({
      name: m.name,
      status: m.status,
      scheduled_for: m.scheduled_for,
    })),
  };
}

async function loadStatus() {
  try {
    const r = await fetch(STATUS_DIRECT, { cache: 'no-store' });
    if (!r.ok) throw new Error('direct ' + r.status);
    lastStatus = shapeStatus(await r.json());
  } catch {
    try {
      const r = await fetch('/api/status');
      lastStatus = await r.json();
    } catch {
      lastStatus = { ok: false };
    }
  }
  renderBanner(lastStatus);
  renderComponents(lastStatus);
  renderIncidents(lastStatus);
}

async function loadEvents() {
  try {
    const r = await fetch('/api/events');
    const j = await r.json();
    lastEvents = j.events || [];
  } catch {
    lastEvents = [];
  }
  renderFeed();
  updateFooter();
}

function updateFooter() {
  const meta = document.getElementById('footMeta');
  const n = lastEvents.length;
  meta.textContent = `${t('updated')} ${new Date().toLocaleTimeString()} · ${n}`;
}

async function refreshAll() {
  await Promise.all([loadStatus(), loadEvents()]);
}

// ---------- events ----------
document.getElementById('langToggle').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  lang = b.dataset.lang;
  localStorage.setItem('lang', lang);
  applyStaticI18n();
  renderBanner(lastStatus);
  renderComponents(lastStatus);
  renderIncidents(lastStatus);
  renderFeed();
  updateFooter();
});

document.getElementById('filters').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  activeCat = b.dataset.cat;
  document
    .querySelectorAll('#filters button')
    .forEach((x) => x.classList.toggle('active', x === b));
  renderFeed();
});

// 刷新按钮只重新读取数据(状态 + 已存事件),不触发付费抓取。
// 真正的抓取由后端 cron / 定时任务负责。
document.getElementById('refreshBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.classList.add('spin');
  await refreshAll();
  btn.classList.remove('spin');
});

// ---------- Web Push 通知 ----------
let pushReg = null; // ServiceWorkerRegistration
let pushKey = null; // VAPID 公钥(base64url)
let pushOn = false; // 当前是否已订阅

function updateNotifyLabel() {
  const btn = document.getElementById('notifyBtn');
  if (!btn || btn.hidden) return;
  btn.title = t(pushOn ? 'notify_disable' : 'notify_enable');
  btn.setAttribute('aria-pressed', pushOn ? 'true' : 'false');
  btn.classList.toggle('on', pushOn);
}

// 播放一次性铃铛动效:'ring'=开启(摇铃+光环),'muted'=关闭(无力晃动)。
// 重置后重新触发,确保连续点击也能重播动画。
function animateBell(btn, cls) {
  btn.classList.remove('ring', 'muted');
  void btn.offsetWidth; // 强制回流,重启 CSS 动画
  btn.classList.add(cls);
  btn.addEventListener('animationend', () => btn.classList.remove(cls), { once: true });
}

let hintTimer = null;
function showHint(key, autoHideMs) {
  const hint = document.getElementById('notifyHint');
  document.getElementById('notifyHintText').textContent = t(key);
  // 重置离场状态并强制回流,确保连续提示也能重播入场动画
  hint.classList.remove('leaving');
  hint.hidden = false;
  void hint.offsetWidth;
  clearTimeout(hintTimer);
  if (autoHideMs) hintTimer = setTimeout(hideHint, autoHideMs);
}

// 先播离场动画,再真正隐藏(尊重 reduced-motion:无动画时直接隐藏)
function hideHint() {
  const hint = document.getElementById('notifyHint');
  if (hint.hidden) return;
  clearTimeout(hintTimer);
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce) {
    hint.hidden = true;
    return;
  }
  const done = () => {
    hint.hidden = true;
    hint.classList.remove('leaving');
  };
  hint.classList.add('leaving');
  // animationend 正常会触发;加一个兜底定时器,防止后台标签页/未绘制时事件丢失而卡住
  hint.addEventListener('animationend', done, { once: true });
  hintTimer = setTimeout(done, 260);
}

function urlB64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function toggleNotify() {
  const btn = document.getElementById('notifyBtn');
  btn.disabled = true;
  try {
    const current = await pushReg.pushManager.getSubscription();
    if (current) {
      // 退订:先告诉后端,再本地退订
      await fetch('/api/push/unsubscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: current.endpoint }),
      }).catch(() => {});
      await current.unsubscribe();
      pushOn = false;
      updateNotifyLabel();
      animateBell(btn, 'muted');
      showHint('notify_off', 2000);
    } else {
      if (Notification.permission === 'denied') return showHint('notify_blocked');
      const perm = await Notification.requestPermission(); // 必须在点击事件里直接调
      if (perm !== 'granted') return showHint('notify_blocked');
      const sub = await pushReg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlB64ToUint8Array(pushKey),
      });
      await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(sub),
      });
      pushOn = true;
      updateNotifyLabel();
      animateBell(btn, 'ring');
      showHint('notify_on', 2500);
    }
  } catch (e) {
    console.error('[push]', e);
    showHint('notify_error', 3000);
  } finally {
    btn.disabled = false;
  }
}

async function initPush() {
  const btn = document.getElementById('notifyBtn');
  const closeBtn = document.getElementById('notifyHintClose');
  if (closeBtn) closeBtn.addEventListener('click', hideHint);

  const hasNotif = 'Notification' in window;
  const hasSW = 'serviceWorker' in navigator;
  const hasPush = 'PushManager' in window;
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const isIOS =
    /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  // iOS Safari 标签页里没有 PushManager —— 显示按钮,点了引导"加主屏"
  if (!hasSW || !hasPush || !hasNotif) {
    if (isIOS && !isStandalone) {
      btn.hidden = false;
      btn.addEventListener('click', () => showHint('notify_ios'));
    }
    return; // 其余不支持的浏览器:不显示按钮
  }

  // 后端是否配了 VAPID
  let cfg = null;
  try {
    cfg = await (await fetch('/api/push/config')).json();
  } catch {}
  if (!cfg || !cfg.enabled || !cfg.publicKey) return; // 未配置:静默不显示
  pushKey = cfg.publicKey;

  try {
    pushReg = await navigator.serviceWorker.register('/sw.js');
    pushOn = !!(await pushReg.pushManager.getSubscription());
  } catch (e) {
    console.error('[push] sw register failed', e);
    return;
  }

  btn.hidden = false;
  updateNotifyLabel();
  btn.addEventListener('click', toggleNotify);
}

// ---------- init ----------
applyStaticI18n();
refreshAll();
initPush();
setInterval(loadStatus, 60_000); // 状态每分钟自动刷新
setInterval(loadEvents, 5 * 60_000); // 事件流每 5 分钟自动刷新(读 KV，不触发抓取，零费用）
