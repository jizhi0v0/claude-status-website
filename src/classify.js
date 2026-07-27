// 把一条推文分类成 reset / new_model / news / other，并抽取结构化字段。
// 两条路径：本地关键词规则（免费）+ 可选的 Claude API（更准、能产出中英文摘要）。
import { config, llmEnabled } from '../config.js';

export const CATEGORIES = ['reset', 'new_model', 'new_feature', 'news', 'other'];
const SCOPES = ['all_users', 'partial', 'unknown', 'not_applicable'];
const RESET_TYPES = ['goodwill', 'incident', 'scheduled', 'unknown', 'not_applicable'];

// 把任意 LLM 返回的 JSON 收敛成稳定的事件字段(无效枚举回退默认)。
function normalize(o, classifier) {
  const s = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
  const category = CATEGORIES.includes(o?.category) ? o.category : 'news';
  const isReset = category === 'reset';
  return {
    category,
    title_en: s(o?.title_en),
    title_zh: s(o?.title_zh),
    summary_en: s(o?.summary_en),
    summary_zh: s(o?.summary_zh),
    scope: SCOPES.includes(o?.scope) ? o.scope : isReset ? 'unknown' : 'not_applicable',
    affected: s(o?.affected),
    coverage: s(o?.coverage),
    reset_type: RESET_TYPES.includes(o?.reset_type)
      ? o.reset_type
      : isReset ? 'unknown' : 'not_applicable',
    model_name: s(o?.model_name),
    classifier,
  };
}

// ---------- 规则分类（始终可用，无需 key） ----------
export function classifyByRules(tweet) {
  const t = (tweet.text || '').toLowerCase();

  const mentionsReset = /\breset(s|ting|)\b/.test(t);
  const mentionsLimit = /(usage )?limit|5-hour|five-hour|weekly|rate limit|quota/.test(t);
  const isReset = mentionsReset && mentionsLimit;

  // 真·新模型 = 出现「具体模型名(系列+版本号)」+ 发布动词。
  // 否则像 "Claude Code is now available" 这种产品上线会被误判成新模型
  // ——「Claude Code / Cowork / Console」是产品,不是模型。
  // 版本号写成 \d+(\.\d+)*,别用 [\d.]+ —— 后者会把句末的句号一起吃进去("Claude Opus 5.")。
  const modelName = tweet.text.match(
    /\bclaude\s+(opus|sonnet|haiku|fable|mythos)\b\s*\d+(?:\.\d+)*/i
  );
  const launchVerb =
    /(introduc|launch|unveil|announc|rolling out|now available|available now|meet |new model)/.test(
      t
    );
  const isNewModel = !!modelName && launchVerb;

  // 产品/功能上新 = 有「发布/上线」动词但不是模型(没有具体模型名),
  // 或直接点名了常见功能/产品(Artifacts/Skills/Connectors/Claude Code 等)——
  // 这样连"功能说明"类推文也会进 new_feature,而不是落到我们不关注的 news。
  const mentionsFeature =
    /\b(artifacts?|skills?|connectors?|plugins?|cowork|claude code|mcp|subagents?|hooks?)\b/.test(
      t
    );
  // research/blog 类推文常常顺带提到产品名、甚至句中带 "introduces a framework"
  // 这类弱发布动词。判定:真·上新通常以发布动词「开头」(Introducing X);
  // 若是研究/博客信号且并非以发布动词开头,就压回我们不关注的 news。
  const mentionsResearch =
    /\b(research|blog|paper|study|economic|framework|report|recap)\b/.test(t);
  const leadingLaunch = /^\s*(introduc|launch|unveil|announc|meet\b|new:|now available)/i.test(
    tweet.text
  );
  const isResearchPost = mentionsResearch && !leadingLaunch;
  const isNewFeature =
    !isNewModel && !isResearchPost && (launchVerb || mentionsFeature);

  // 分发/可用性公告:已有模型或产品在某云/平台/市场/区域上线 → news(不是新能力)。
  // 例:"Claude in Microsoft Foundry is now generally available"、"Claude Desktop now on AWS"。
  // 必须同时命中「云/平台名」+「可用性动词」,避免误伤真正的新能力。
  const mentionsCloud =
    /\b(azure|aws|amazon (web services|bedrock)|bedrock|google cloud|gcp|vertex( ai)?|microsoft foundry|foundry|sagemaker|databricks|snowflake|oci|oracle cloud)\b/.test(
      t
    );
  const availabilityVerb =
    /(now (generally )?available|generally available|now (on|in|live|hosted)|hosted on|comes to|available (on|across|in)|expand(ing|s)? to)/.test(
      t
    );
  const isDistribution = mentionsCloud && availabilityVerb;

  // 回归/重新上线:已有模型重新可用(常附带安全措施更新/临时开放窗口)→ news,不是新模型。
  // 例:"Fable 5 returns"、"Claude Opus 4.7 is back"。命中「回归动词」即可,不要求带发布动词。
  const isReRelease =
    /\b(returns?|returning|is back|back online|re-?releas(e|ed|ing)|re-?launch(es|ed|ing)?|re-?enabl(e|ed)|reinstat(e|ed))\b/.test(t) ||
    /\bavailable again\b/.test(t) ||
    (availabilityVerb && /\bagain\b/.test(t)) ||
    /回归|重新上线|回来了|恢复上线|再次上线/.test(tweet.text);

  let category = 'news';
  if (isReset) category = 'reset';
  else if (isDistribution) category = 'news';
  else if (isReRelease) category = 'news';
  else if (isNewModel) category = 'new_model';
  else if (isNewFeature) category = 'new_feature';

  // reset 范围
  let scope = 'not_applicable';
  let affected = '';
  let coverage = '';
  let reset_type = 'not_applicable';
  if (category === 'reset') {
    if (/everyone|all plans|all users|across all/.test(t)) {
      scope = 'all_users';
      affected = 'everyone / all plans';
    } else if (/\b~?\d{1,3}\s?%/.test(t) || /some (users|cases|customers)|a subset|affected/.test(t)) {
      scope = 'partial';
      const m = tweet.text.match(/~?\d{1,3}\s?%[^.]*?(users|customers|accounts)?/i);
      affected = m ? m[0].trim() : 'a subset of users';
    } else {
      scope = 'unknown';
    }
    const cov = [];
    if (/5-hour|five-hour/.test(t)) cov.push('5-hour');
    if (/weekly/.test(t)) cov.push('weekly');
    coverage = cov.length ? `${cov.join(' & ')} usage limits` : 'usage limits';

    if (/bug|incident|incorrect|blocked|disruption|outage|error/.test(t)) reset_type = 'incident';
    else if (/enjoy|weekend|gift|on us|thank|goodwill/.test(t)) reset_type = 'goodwill';
    else reset_type = 'unknown';
  }

  // 模型名
  let model_name = '';
  if (category === 'new_model') {
    const m = tweet.text.match(/Claude\s+(Opus|Sonnet|Haiku|Fable|Mythos)(?:\s*\d+(?:\.\d+)*)?/i);
    if (m) model_name = m[0].trim();
  }

  return {
    category,
    scope,
    affected,
    coverage,
    reset_type,
    model_name,
    title_en: defaultTitle(category, { model_name, scope }),
    title_zh: defaultTitleZh(category, { model_name, scope }),
    summary_en: tweet.text,
    summary_zh: '',
    classifier: 'rules',
  };
}

function defaultTitle(cat, { model_name, scope }) {
  if (cat === 'reset')
    return scope === 'all_users' ? 'Usage limits reset for everyone' : 'Usage limits reset';
  if (cat === 'new_model') return model_name ? `New model: ${model_name}` : 'New model';
  if (cat === 'new_feature') return 'New feature';
  if (cat === 'news') return 'Update';
  return 'Other';
}
function defaultTitleZh(cat, { model_name, scope }) {
  if (cat === 'reset') return scope === 'all_users' ? '全员用量额度已重置' : '用量额度重置';
  if (cat === 'new_model') return model_name ? `新模型：${model_name}` : '新模型发布';
  if (cat === 'new_feature') return '新功能';
  if (cat === 'news') return '动态';
  return '其它';
}

// ---------- Claude 分类（可选） ----------
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    category: { type: 'string', enum: CATEGORIES },
    title_en: { type: 'string' },
    title_zh: { type: 'string' },
    summary_en: { type: 'string' },
    summary_zh: { type: 'string' },
    scope: {
      type: 'string',
      enum: ['all_users', 'partial', 'unknown', 'not_applicable'],
    },
    affected: { type: 'string' },
    coverage: { type: 'string' },
    reset_type: {
      type: 'string',
      enum: ['goodwill', 'incident', 'scheduled', 'unknown', 'not_applicable'],
    },
    model_name: { type: 'string' },
  },
  required: [
    'category',
    'title_en',
    'title_zh',
    'summary_en',
    'summary_zh',
    'scope',
    'affected',
    'coverage',
    'reset_type',
    'model_name',
  ],
};

export const SYSTEM = `You classify tweets from official Anthropic / Claude accounts (e.g. @ClaudeDevs, @AnthropicAI, @claudeai).

We care about exactly three categories — "reset", "new_model", and "new_feature" — and need them separated precisely. Generic "news" is explicitly LOW priority: only fall back to it when none of the three fit. Never use "news" for something that is actually a product feature/capability.

Pick exactly one category:
- "reset": announcements about resetting usage limits (5-hour / weekly / rate limits / quota), whether proactively (goodwill) or to remediate a bug/incident.
- "new_model": announcing or launching a new Claude *model* (e.g. Claude Opus 4.8, Claude Fable 5). An actual model only — never a product or feature. The model must be genuinely NEW: a model that is *returning*, being *re-released*, or coming *back online* after being pulled is NOT a new model — that is re-availability of an existing model, so classify it "news".
- "new_feature": a NEW product *capability* — something Claude or a Claude product can now DO that it couldn't before, or an explainer of how such a capability works. Covers Artifacts, Skills, Connectors, Plugins, MCP, Cowork, subagents, hooks, memory, and new Claude Code abilities. The test: does the tweet describe a new thing users can DO? Prefer this over "news" whenever it does, even if it reads as an explainer rather than a launch.
- "news": product-adjacent news that is NOT a new capability. This INCLUDES distribution / availability announcements — an EXISTING model or product simply becoming available on a new cloud, platform, marketplace, or region (e.g. "Claude now on Azure / AWS / Google Cloud / Microsoft Foundry / Bedrock / Vertex", "generally available on <platform>", "Claude Desktop now on <cloud>"). A new sales / hosting channel for something that already exists is NOT a new capability. This ALSO INCLUDES re-availability of an EXISTING model — a model *returning*, being *re-released*, or brought *back online* / *re-enabled* (e.g. "Fable 5 returns", "Opus 4.7 is back"), possibly bundled with updated safety/security measures or a temporary access window. A model coming back is not a new model. Also research/blog write-ups, partnerships, events, policy, hiring, recaps. Use sparingly.
- "other": not relevant to Claude product status (memes, replies, unrelated chatter).

Decision rule for availability: "X is now available on <cloud/platform/region>" → "news" (distribution of an existing thing). "<existing model> returns / is back / re-released / back online" → "news" (re-availability of an existing model, NOT a new launch). "Claude / the product can now do <Z>" → "new_feature" (a new capability). When a tweet just announces an existing model or product landing on a cloud/platform, or an existing model returning, classify it "news" even though it uses launch words like "available" or "generally available".

For reset tweets, fill:
- scope: "all_users" if it covers everyone / all plans; "partial" if a subset / percentage / "some users"; else "unknown".
- affected: who is affected, short phrase quoting the tweet (e.g. "~3% of Claude Code Max and Pro users"). "" if not a reset.
- coverage: which limits were reset (e.g. "5-hour and weekly usage limits"). "" if not a reset.
- reset_type: "incident" if remediating a bug/outage; "goodwill" if proactive/gift; "scheduled" if a planned reset; else "unknown".
For non-reset tweets, set scope="not_applicable", reset_type="not_applicable", affected="", coverage="".

For new_model tweets, set model_name to the model (e.g. "Claude Fable 5"); else "".

Always provide a concise bilingual title and 1-2 sentence summary: title_en/title_zh and summary_en/summary_zh (zh = 简体中文).

Title scoping rule: the title must name the actual ACTION and WHO/WHAT it applies to — never the mere OCCASION that prompted it. When a tweet is framed "Now that <occasion>, we've <action> for <scope>", do NOT make <occasion> the object of the title. Mentioning the occasion as a lead-in is fine, but the action's true scope must be explicit and must match the structured fields (for resets: an all_users reset is "everyone / 全员", not a model/product that is only the reason). Reset example — tweet "Now that Fable 5 is ready to build (again), we've reset everyone's 5-hour and weekly rate limits" → GOOD: "Fable 5 is back — usage limits reset for everyone" / "Fable 5 回归，全员用量限制重置", or plainly "Usage limits reset for everyone"; BAD: "Usage limits reset for Fable 5" / "Fable 5 使用限制重置" (Fable 5 was the reason, not what was reset).`;

let clientPromise = null;
async function getClient() {
  if (!clientPromise) {
    clientPromise = (async () => {
      const mod = await import('@anthropic-ai/sdk');
      const Anthropic = mod.default;
      return new Anthropic({ apiKey: config.anthropicApiKey });
    })();
  }
  return clientPromise;
}

export async function classifyByClaude(tweet) {
  const client = await getClient();
  const res = await client.messages.create({
    model: config.classifierModel,
    max_tokens: 1024,
    system: SYSTEM,
    output_config: { format: { type: 'json_schema', schema: SCHEMA } },
    messages: [
      {
        role: 'user',
        content: `Account: @${tweet.account}\nDate: ${tweet.created_at}\nTweet:\n${tweet.text}`,
      },
    ],
  });
  const block = res.content.find((b) => b.type === 'text');
  if (!block) throw new Error('no text block in response');
  return normalize(JSON.parse(block.text), config.classifierModel);
}

// OpenAI 兼容端点(DeepSeek 等):原生 fetch + JSON 输出,零额外依赖。
export const JSON_KEYS =
  'category, title_en, title_zh, summary_en, summary_zh, scope, affected, coverage, reset_type, model_name';

// 思考模式的输出可能带 ```json 围栏或前言,做容错解析。
function parseLooseJSON(s) {
  if (!s) throw new Error('empty content');
  try {
    return JSON.parse(s);
  } catch {
    const m = s.match(/\{[\s\S]*\}/); // 抓第一个 {...}
    if (m) return JSON.parse(m[0]);
    throw new Error('no JSON in response');
  }
}

export async function classifyByOpenAI(tweet) {
  const body = {
    model: config.classifierModel,
    stream: false,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content:
          SYSTEM + `\n\nReturn ONLY a JSON object with exactly these keys: ${JSON_KEYS}.`,
      },
      {
        role: 'user',
        content: `Account: @${tweet.account}\nDate: ${tweet.created_at}\nTweet:\n${tweet.text}`,
      },
    ],
  };
  if (config.reasoningEffort) {
    // DeepSeek V4 思考模式:开启 + 设深度;思考模型忽略/拒绝 temperature,故不传
    body.thinking = { type: 'enabled' };
    body.reasoning_effort = config.reasoningEffort; // 'high' | 'max'
  } else {
    // V4 的 thinking 默认是 enabled,必须显式关掉才等价于过去的 deepseek-chat。
    body.thinking = { type: 'disabled' };
    body.temperature = 0;
  }

  const res = await fetch(`${config.llmBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${config.llmApiKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`LLM ${res.status}: ${errBody.slice(0, 200)}`);
  }
  const data = await res.json();
  // 思考内容在 reasoning_content,最终答案(JSON)在 content
  const content = data?.choices?.[0]?.message?.content;
  return normalize(parseLooseJSON(content), config.classifierModel);
}

// ---------- 跨账户/跨 thread 判重（可选，搭在 LLM 上） ----------
// groupByThread 只能按 conversation_id/引用 关联;不同账户、不同 thread 的同一则官宣
// 关联不到。这里把候选事件 + 最近若干已有事件喂给 LLM,判断是否同一件事。
const DEDUP_SYS = `You decide if a NEW post from an official Anthropic/Claude account reports the SAME real-world announcement/event as one already in the list.
Rules:
- SAME = the same launch/announcement/incident, even if posted by a DIFFERENT account or worded differently (e.g. @ClaudeDevs and @claudeai announcing the same feature the same day).
- NOT the same = a different model, a different feature, a different incident, or a distinct follow-up ACTION (e.g. an incident-remediation reset vs a separate goodwill all-users reset are TWO events).
Return ONLY JSON: {"duplicate_of":"<id from the list, or empty string>","confidence":0..1,"reason":"<short>"}.`;

const fmtEvt = (e) =>
  `id=${e.id} | @${e.account} | ${(e.created_at || '').slice(0, 10)} | ${e.title_en || ''} | ${(e.text || '').replace(/\s+/g, ' ').slice(0, 200)}`;

async function dedupOpenAI(user) {
  const res = await fetch(`${config.llmBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.llmApiKey}` },
    body: JSON.stringify({
      model: config.classifierModel,
      stream: false,
      temperature: 0,
      thinking: { type: 'disabled' }, // 判重是小任务,不用思考模式(V4 默认开)
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: DEDUP_SYS },
        { role: 'user', content: user },
      ],
    }),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}`);
  const d = await res.json();
  return parseLooseJSON(d?.choices?.[0]?.message?.content);
}

async function dedupClaude(user) {
  const client = await getClient();
  const res = await client.messages.create({
    model: config.classifierModel,
    max_tokens: 300,
    system: DEDUP_SYS,
    output_config: {
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            duplicate_of: { type: 'string' },
            confidence: { type: 'number' },
            reason: { type: 'string' },
          },
          required: ['duplicate_of', 'confidence', 'reason'],
        },
      },
    },
    messages: [{ role: 'user', content: user }],
  });
  const block = res.content.find((b) => b.type === 'text');
  if (!block) throw new Error('no text block');
  return JSON.parse(block.text);
}

// findDuplicate(candidate, recent) -> { duplicate_of, confidence, reason } | null
// candidate/recent 都用 { id?, account, created_at, title_en, text } 形状。失败/未启用 LLM 返回 null(=不判重)。
export async function findDuplicate(candidate, recent) {
  if (!llmEnabled() || !Array.isArray(recent) || recent.length === 0) return null;
  const user = `NEW post:\n${fmtEvt(candidate)}\n\nExisting events:\n${recent
    .map((e, i) => `${i + 1}. ${fmtEvt(e)}`)
    .join('\n')}`;
  try {
    const obj = config.classifierProvider === 'openai' ? await dedupOpenAI(user) : await dedupClaude(user);
    return {
      duplicate_of: String(obj?.duplicate_of || ''),
      confidence: Number(obj?.confidence) || 0,
      reason: String(obj?.reason || ''),
    };
  } catch {
    return null; // 判重失败绝不阻塞主流程,当作不重复
  }
}

// 统一入口：能用 LLM 就按 provider 走(DeepSeek/Anthropic),失败回退规则。
export async function classify(tweet) {
  if (llmEnabled()) {
    try {
      return config.classifierProvider === 'openai'
        ? await classifyByOpenAI(tweet)
        : await classifyByClaude(tweet);
    } catch (err) {
      const fallback = classifyByRules(tweet);
      fallback.classifier = 'rules(fallback)';
      fallback._classify_error = String(err?.message || err);
      return fallback;
    }
  }
  return classifyByRules(tweet);
}
