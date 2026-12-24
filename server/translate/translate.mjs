/**
 * 翻译调度层：把统一的 {texts, config} 分发到各家协议适配器。
 * - 统一 sha1 文本缓存（按 服务/地址/模型 分桶）
 * - 免费服务自动回退链 + 冷却
 * - 大模型走「JSON 数组」批量协议，解析失败自动二分降级
 *
 * 各接口的端点与参数按公开协议实现，未复制第三方项目代码。
 */

import crypto from 'node:crypto';

import * as store from './cache.mjs';
import { getProvider, PROVIDERS } from './providers.mjs';

/* ------------------------------------------------------------------ */
/* 缓存：统一落在 SQLite 的 translations 表，跨文档复用，不再写 JSON 文件  */
/* ------------------------------------------------------------------ */
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const stripSlash = (u) => (u || '').replace(/\/+$/, '');

/* ------------------------------------------------------------------ */
/* 配置归一化                                                          */
/* ------------------------------------------------------------------ */
function normalizeConfig(raw = {}) {
  const key = PROVIDERS[raw.provider] ? raw.provider : 'free';
  const meta = getProvider(key);
  const def = meta.defaults || {};

  return {
    provider: key,
    kind: meta.kind,
    label: meta.label,
    apiKey: str(raw.apiKey) || envKeyFor(key),
    appId: str(raw.appId) || str(process.env.BAIDU_APP_ID),
    baseUrl: stripSlash(str(raw.baseUrl) || def.baseUrl || ''),
    model: str(raw.model) || def.model || '',
    disableThinking: Boolean(raw.disableThinking),
  };
}

/** 给 OpenAI 兼容请求附上关闭思考的参数（DeepSeek/豆包/Moonshot、Qwen/vLLM、OpenAI o/gpt-5 分别兼容） */
function applyThinkingOff(body, disableThinking, model = '') {
  if (!disableThinking) return;
  if (/^(o1|o3|o4|gpt-5)/i.test(model) && !/chat/i.test(model)) {
    body.reasoning_effort = 'low';
    delete body.temperature;
    return;
  }
  body.thinking = { type: 'disabled' };
  body.enable_thinking = false;
  body.chat_template_kwargs = { enable_thinking: false };
}

function envKeyFor(provider) {
  if (provider === 'deepseek') return str(process.env.DEEPSEEK_API_KEY) || str(process.env.OPENAI_API_KEY);
  if (provider === 'openai' || provider === 'custom') return str(process.env.OPENAI_API_KEY);
  if (provider === 'gemini') return str(process.env.GEMINI_API_KEY);
  if (provider === 'claude') return str(process.env.ANTHROPIC_API_KEY);
  if (provider === 'deepl') return str(process.env.DEEPL_API_KEY);
  return '';
}

function cacheTag(cfg) {
  return `${cfg.kind === 'chain' ? 'chain' : cfg.provider}|${cfg.baseUrl}|${cfg.model}`;
}

/* ------------------------------------------------------------------ */
/* 通用 HTTP                                                           */
/* ------------------------------------------------------------------ */
async function httpJson(url, init, { timeout = 60000, what = '翻译服务' } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let resp;
  try {
    resp = await fetch(url, { ...init, signal: ctrl.signal });
  } catch (e) {
    clearTimeout(timer);
    const err = new Error(
      e.name === 'AbortError' ? `${what}请求超时（${timeout / 1000}s）` : `无法连接${what}：${e.message}`
    );
    err.status = 502;
    err.code = 'network';
    throw err;
  }
  clearTimeout(timer);

  const raw = await resp.text();
  if (!resp.ok) {
    let detail = raw.slice(0, 300).replace(/\s+/g, ' ');
    try {
      const j = JSON.parse(raw);
      detail = j.error?.message || j.message || j.base_resp?.status_msg || detail;
    } catch {}
    // 保留上游真实状态码语义（401 鉴权 / 402 欠费 / 404 模型或地址错 / 429 限流 / 400 参数错），不再一律拍成 502
    const MAP = {
      400: { status: 400, code: 'bad_request', msg: '请求参数被模型服务拒绝' },
      401: { status: 401, code: 'auth_failed', msg: 'API Key 无效或鉴权失败，请检查 Key 是否正确' },
      402: { status: 402, code: 'insufficient_balance', msg: '模型账户余额不足或已欠费，请先充值' },
      403: { status: 403, code: 'auth_failed', msg: '当前 API Key 无权限访问该模型或服务（403）' },
      404: { status: 404, code: 'not_found', msg: '接口地址或模型不存在（404，请检查接口地址与模型名称）' },
      429: { status: 429, code: 'rate_limit', msg: '模型服务触发限流或额度上限（429），请稍后重试或降低并发' },
    };
    const hit = MAP[resp.status];
    const msg = hit
      ? `${what}：${hit.msg}${detail ? `（${detail}）` : ''}`
      : `${what}返回 ${resp.status}${detail ? `：${detail}` : ''}`;
    const err = new Error(msg);
    err.upstreamStatus = resp.status;
    err.status = hit ? hit.status : 502;
    err.code = hit ? hit.code : 'upstream_error';
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error(`${what}返回的不是 JSON（可能被拦截或接口已变更）`), {
      status: 502,
      code: 'bad_format',
      retryable: true,
    });
  }
}

/** 兼容用户把完整 endpoint 粘进 Base URL 的写法，避免拼出 /chat/completions/chat/completions 404 */
function chatCompletionsUrl(baseUrl) {
  const b = stripSlash(String(baseUrl || ''));
  return /\/chat\/completions$/i.test(b) ? b : `${b}/chat/completions`;
}

function claudeMessagesUrl(baseUrl) {
  const b = stripSlash(String(baseUrl || ''));
  if (/\/v1\/messages$/i.test(b)) return b;
  if (/\/v1$/i.test(b)) return `${b}/messages`;
  return `${b}/v1/messages`;
}

function deepLTranslateUrl(baseUrl) {
  const b = stripSlash(String(baseUrl || ''));
  if (/\/v2\/translate$/i.test(b)) return b;
  if (/\/v2$/i.test(b)) return `${b}/translate`;
  return `${b}/v2/translate`;
}


/** 模型列表 URL：兼容误填完整 chat/completions、messages 或 generateContent 模板地址 */
function modelsListUrl(kind, baseUrl) {
  const raw = stripSlash(String(baseUrl || ''));
  if (kind === 'claude') {
    const b = raw.split('?')[0];
    if (/\/v1\/models$/i.test(b)) return b;
    if (/\/v1\/messages$/i.test(b)) return b.replace(/\/messages$/i, '/models');
    if (/\/v1$/i.test(b)) return `${b}/models`;
    return `${b}/v1/models`;
  }
  if (kind === 'gemini') {
    const clean = (raw || 'https://generativelanguage.googleapis.com/v1beta').split('?')[0];
    const mIdx = clean.indexOf('/models/');
    if (mIdx >= 0) return `${clean.slice(0, mIdx)}/models`;
    if (/\/models$/i.test(clean)) return clean;
    return `${clean}/models`;
  }
  const clean = (raw || 'https://api.openai.com/v1').split('?')[0];
  if (/\/models$/i.test(clean)) return clean;
  if (/\/chat\/completions$/i.test(clean)) return clean.replace(/\/chat\/completions$/i, '/models');
  return `${clean}/models`;
}

/** 按当前服务商协议与 Key 拉取可用模型 ID 列表（只读 GET，不消耗生成 token） */
async function listModels(rawCfg = {}) {
  const cfg = normalizeConfig(rawCfg);
  if (!['openai', 'gemini', 'claude'].includes(cfg.kind)) {
    throw Object.assign(new Error('当前服务商不支持拉取模型列表（仅 AI 大模型支持）'), {
      status: 400,
      code: 'unsupported_models',
    });
  }
  const ids = [];
  const add = (v) => {
    const s = String(v || '').trim();
    if (s && !ids.includes(s)) ids.push(s);
  };
  const timeout = 30000;

  if (cfg.kind === 'openai') {
    const headers = { accept: 'application/json' };
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    const j = await httpJson(
      modelsListUrl('openai', cfg.baseUrl),
      { method: 'GET', headers },
      { timeout, what: '模型列表接口' },
    );
    const arr = Array.isArray(j) ? j : Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
    for (const item of arr) add(typeof item === 'string' ? item : item?.id || item?.name);
  } else if (cfg.kind === 'claude') {
    if (!cfg.apiKey) {
      throw Object.assign(new Error('请先填写 Claude API Key（或配置环境变量 ANTHROPIC_API_KEY）后再获取模型列表'), {
        status: 400,
        code: 'missing_api_key',
      });
    }
    let afterId = '';
    for (let page = 0; page < 5; page++) {
      const base = modelsListUrl('claude', cfg.baseUrl);
      const url = afterId
        ? `${base}?limit=100&after_id=${encodeURIComponent(afterId)}`
        : `${base}?limit=100`;
      const j = await httpJson(
        url,
        {
          method: 'GET',
          headers: {
            accept: 'application/json',
            'x-api-key': cfg.apiKey,
            'anthropic-version': '2023-06-01',
          },
        },
        { timeout, what: 'Claude 模型列表接口' },
      );
      for (const item of j.data || []) add(item?.id || item);
      if (!j.has_more || !j.last_id) break;
      afterId = j.last_id;
    }
  } else if (cfg.kind === 'gemini') {
    if (!cfg.apiKey) {
      throw Object.assign(new Error('请先填写 Gemini API Key（或配置环境变量 GEMINI_API_KEY）后再获取模型列表'), {
        status: 400,
        code: 'missing_api_key',
      });
    }
    let pageToken = '';
    for (let page = 0; page < 5; page++) {
      const u = new URL(modelsListUrl('gemini', cfg.baseUrl));
      u.searchParams.set('key', cfg.apiKey);
      u.searchParams.set('pageSize', '100');
      if (pageToken) u.searchParams.set('pageToken', pageToken);
      const j = await httpJson(
        u.toString(),
        { method: 'GET', headers: { accept: 'application/json', 'x-goog-api-key': cfg.apiKey } },
        { timeout, what: 'Gemini 模型列表接口' },
      );
      for (const m of j.models || []) {
        if (Array.isArray(m.supportedGenerationMethods) && !m.supportedGenerationMethods.includes('generateContent')) continue;
        add(String(m?.name || m || '').replace(/^models\//i, ''));
      }
      if (!j.nextPageToken) break;
      pageToken = j.nextPageToken;
    }
  }

  ids.sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }));
  return { models: ids, count: ids.length };
}
function timeoutFor(kind) {
  return kind === 'openai' || kind === 'gemini' || kind === 'claude' ? 180000 : 30000;
}

async function postChatCompletions(url, headers, body, timeout, what) {
  return httpJson(url, { method: 'POST', headers, body: JSON.stringify(body) }, { timeout, what });
}

function shouldRetryWithoutSampling(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  const is400 = err.upstreamStatus === 400 || /返回 400/.test(msg);
  return is400 && /temperature|top_p|unsupported|unrecognized|extra_forbidden|not support|does not support/i.test(msg);
}

/* ------------------------------------------------------------------ */
/* 语言代码                                                            */
/* ------------------------------------------------------------------ */
const LANG = {
  microsoft: { from: 'en', to: 'zh-Hans' },
  google: { from: 'en', to: 'zh-CN' },
  yandex: { from: 'en', to: 'zh' },
  tencent: { from: 'en', to: 'zh' },
  volc: { from: 'en', to: 'zh' },
  deeplx: { from: 'EN', to: 'ZH' },
  baidu: { from: 'en', to: 'zh' },
};

/* ------------------------------------------------------------------ */
/* 大模型：OpenAI 兼容                                                  */
/* ------------------------------------------------------------------ */
const SYSTEM_PROMPT = [
  '你是一名专业的学术论文翻译。将用户给出的英文段落逐条翻译成流畅、准确的简体中文。',
  '要求：',
  '1. 保持学术语体，术语准确且全文统一；',
  '2. 保留公式、变量名、数字、引用标记（如 [12]、(1)）原样；',
  '3. 不要解释、不要总结、不要合并或拆分条目，严禁遗漏任何一段；',
  '4. 默认只输出 JSON：{"translations":["第1段译文","第2段译文",...]}，字符串内部换行用 \\n 转义；',
  '   若不便输出严格 JSON，则严格按 <<<SEG 1>>>、<<<SEG 2>>> … 标记逐段分隔输出译文，不要加任何前言或编号说明。',
].join('\n');

function buildUserPrompt(texts) {
  const body = texts
    .map((t, i) => `<<<SEG ${i + 1}>>>\n${t.replace(/\s+\n/g, '\n').trim()}`)
    .join('\n\n');
  return [
    `下面是 ${texts.length} 段英文，请逐段翻译。`,
    `输出格式：{"translations": ["第1段译文", "第2段译文", ...]}，数组长度必须严格等于 ${texts.length}。`,
    '',
    body,
  ].join('\n');
}

async function callOpenAI(texts, cfg) {
  if (!cfg.baseUrl) throw Object.assign(new Error('缺少接口地址（Base URL）'), { status: 400, code: 'missing_base_url' });
  const meta = getProvider(cfg.provider);
  if (meta?.needsKey !== false && !cfg.apiKey) {
    throw Object.assign(new Error('缺少 API Key，请在右上角「设置」里填写。'), { status: 400, code: 'missing_api_key' });
  }

  const headers = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;

  const what = cfg.provider === 'ollama' ? '本地 Ollama（请确认已执行 ollama serve）' : '大模型服务';

  const body = {
    model: cfg.model,
    temperature: 0.2,
    stream: false,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: buildUserPrompt(texts) },
    ],
  };
  applyThinkingOff(body, cfg.disableThinking, cfg.model);
  const url = chatCompletionsUrl(cfg.baseUrl);
  let j = null;
  let lastErr = null;
  // 兼容网关参数差异：temperature / thinking / enable_thinking / chat_template_kwargs / reasoning_effort 被拒时定向去参重试
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      j = await postChatCompletions(url, headers, body, timeoutFor('openai'), what);
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (!adjustChatBodyFor400(body, err)) throw err;
    }
  }
  if (lastErr || !j) throw lastErr || new Error(`${what}请求失败`);

  const choice = j.choices?.[0] || {};
  const content = extractOpenAiReply(j).text;
  const parsed = parseTranslations(content, texts.length);
  if (!parsed) {
    const hint =
      choice.finish_reason === 'length'
        ? '模型输出达到长度上限被截断（若是推理模型，思考 token 可能耗尽预算，建议改用非推理模型或拆少每批段数）'
        : '模型输出格式不符合预期';
    throw Object.assign(new Error(`${what}：${hint}`), { status: 502, code: 'bad_format', retryable: true });
  }
  return parsed;
}

/* ------------------------------------------------------------------ */
/* 大模型：Gemini                                                      */
/* ------------------------------------------------------------------ */
async function callGemini(texts, cfg) {
  if (!cfg.apiKey) throw Object.assign(new Error('缺少 Gemini API Key'), { status: 400, code: 'missing_api_key' });
  const model = cfg.model || 'gemini-2.0-flash';
  const base = cfg.baseUrl || 'https://generativelanguage.googleapis.com/v1beta';

  let url;
  if (base.includes('{model}') || base.includes('{key}')) {
    url = base.replace(/\{model\}/g, encodeURIComponent(model)).replace(/\{key\}/g, encodeURIComponent(cfg.apiKey));
    if (!base.includes('{key}')) url += (url.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(cfg.apiKey);
  } else {
    url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
  }

  const payload = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: buildUserPrompt(texts) }] }],
    generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
  };
  if (cfg.disableThinking) payload.generationConfig.thinkingConfig = { thinkingBudget: 0 };
  const callGen = () => httpJson(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }, { timeout: timeoutFor('gemini'), what: 'Gemini' });
  let j;
  try {
    j = await callGen();
  } catch (err) {
    if (payload.generationConfig.thinkingConfig && /thinking/i.test(String(err?.message || ''))) {
      delete payload.generationConfig.thinkingConfig;
      j = await callGen();
    } else if (shouldRetryWithoutSampling(err)) {
      delete payload.generationConfig.temperature;
      j = await callGen();
    } else {
      throw err;
    }
  }

  const content = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  const parsed = parseTranslations(content, texts.length);
  if (!parsed) {
    throw Object.assign(new Error('Gemini 输出格式不符合预期'), { status: 502, code: 'bad_format', retryable: true });
  }
  return parsed;
}

/* ------------------------------------------------------------------ */
/* 大模型：Claude                                                      */
/* ------------------------------------------------------------------ */
async function callClaude(texts, cfg) {
  if (!cfg.apiKey) throw Object.assign(new Error('缺少 Claude API Key'), { status: 400, code: 'missing_api_key' });
  const base = cfg.baseUrl || 'https://api.anthropic.com';
  const url = claudeMessagesUrl(base);
  const headers = {
    'content-type': 'application/json',
    'x-api-key': cfg.apiKey,
    'anthropic-version': '2023-06-01',
  };
  const payload = {
    model: cfg.model || 'claude-3-5-haiku-latest',
    max_tokens: 8192,
    temperature: 0.2,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: buildUserPrompt(texts) }],
  };
  let j;
  try {
    j = await httpJson(url, { method: 'POST', headers, body: JSON.stringify(payload) }, { timeout: timeoutFor('claude'), what: 'Claude' });
  } catch (err) {
    if (!shouldRetryWithoutSampling(err)) throw err;
    delete payload.temperature;
    j = await httpJson(url, { method: 'POST', headers, body: JSON.stringify(payload) }, { timeout: timeoutFor('claude'), what: 'Claude' });
  }

  const content = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  const parsed = parseTranslations(content, texts.length);
  if (!parsed) {
    throw Object.assign(new Error('Claude 输出格式不符合预期'), { status: 502, code: 'bad_format', retryable: true });
  }
  return parsed;
}

/* ------------------------------------------------------------------ */
/* 微软 Edge 免费接口（原生批量）                                       */
/* ------------------------------------------------------------------ */
const HTML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => HTML_ENTITIES[c]);
}

function unescapeHtml(s) {
  return s
    .replace(/&#(?:0*39|x0*27);/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');
}

async function callMicrosoft(texts, cfg) {
  const lang = LANG.microsoft;
  const url = `https://edge.microsoft.com/translate/translatetext?from=${lang.from}&to=${lang.to}&isEnterpriseClient=false`;
  const j = await httpJson(
    url,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(texts.map(escapeHtml)),
    },
    { timeout: timeoutFor('microsoft'), what: '微软翻译' }
  );

  if (!Array.isArray(j) || j.length !== texts.length) {
    throw Object.assign(new Error('微软翻译返回条数与请求不一致'), { status: 502, code: 'bad_format', retryable: true });
  }
  return j.map((item, i) => {
    const t = item?.translations?.[0]?.text;
    if (typeof t !== 'string' || !t.trim()) {
      throw Object.assign(new Error(`微软翻译第 ${i + 1} 条无译文`), { status: 502, code: 'bad_format' });
    }
    return unescapeHtml(t).trim();
  });
}

/* ------------------------------------------------------------------ */
/* 谷歌免费                                                            */
/* ------------------------------------------------------------------ */
async function oneGoogle(text) {
  const lang = LANG.google;
  const url =
    'https://translate.googleapis.com/translate_a/single?client=gtx&sl=' +
    lang.from +
    '&tl=' +
    lang.to +
    '&dt=t&q=' +
    encodeURIComponent(text);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  let resp;
  try {
    resp = await fetch(url, { signal: ctrl.signal, headers: { 'user-agent': 'Mozilla/5.0' } });
  } catch (e) {
    clearTimeout(timer);
    throw Object.assign(new Error(e.name === 'AbortError' ? '谷歌翻译请求超时' : '谷歌翻译连接失败（可能被网络屏蔽）'), {
      status: 502,
      code: 'network',
    });
  }
  clearTimeout(timer);
  if (!resp.ok) {
    throw Object.assign(new Error(`谷歌翻译返回 ${resp.status}`), { status: 502, code: 'upstream_error' });
  }
  let j;
  try {
    j = await resp.json();
  } catch {
    throw Object.assign(new Error('谷歌翻译返回的不是 JSON'), { status: 502, code: 'bad_format', retryable: true });
  }
  const zh = (j?.[0] || []).map((seg) => seg?.[0] || '').join('');
  if (!zh.trim()) throw Object.assign(new Error('谷歌翻译返回空结果'), { status: 502, code: 'empty' });
  return zh;
}

/* ------------------------------------------------------------------ */
/* Yandex 免费                                                         */
/* ------------------------------------------------------------------ */
async function oneYandex(text) {
  const lang = LANG.yandex;
  const params = new URLSearchParams({
    id: `${crypto.randomUUID().replace(/-/g, '')}-0-0`,
    srv: 'android',
    target_lang: lang.to,
    source_lang: lang.from,
    text,
  });
  const j = await httpJson(
    `https://translate.yandex.net/api/v1/tr.json/translate?${params}`,
    { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '' },
    { timeout: timeoutFor('yandex'), what: 'Yandex 翻译' }
  );
  if (j?.code !== 200) {
    throw Object.assign(new Error(`Yandex 返回 ${j?.code ?? '未知'}${j?.message ? '：' + j.message : ''}`), {
      status: 502,
      code: 'upstream_error',
    });
  }
  const out = Array.isArray(j.text) ? j.text.join('') : '';
  if (!out.trim()) throw Object.assign(new Error('Yandex 返回空结果'), { status: 502, code: 'empty' });
  return out;
}

/* ------------------------------------------------------------------ */
/* 腾讯交互翻译（免费）                                                 */
/* ------------------------------------------------------------------ */
async function oneTencent(text) {
  const lang = LANG.tencent;
  const j = await httpJson(
    'https://transmart.qq.com/api/imt',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://transmart.qq.com' },
      body: JSON.stringify({
        header: {
          fn: 'auto_translation',
          client_key: `browser-chrome-120.0.0-Win32-${crypto.randomUUID()}-${Date.now()}`,
        },
        type: 'plain',
        model_category: 'normal',
        source: { text_list: [text], lang: lang.from },
        target: { lang: lang.to },
      }),
    },
    { timeout: timeoutFor('tencent'), what: '腾讯交互翻译' }
  );
  if (j?.header?.ret_code !== 'succ') {
    throw Object.assign(new Error(`腾讯翻译返回 ${j?.header?.ret_code ?? '未知'}`), {
      status: j?.header?.ret_code === 'Auth-Failed' ? 403 : 502,
      code: 'upstream_error',
    });
  }
  const out = Array.isArray(j.auto_translation) ? j.auto_translation.join('') : '';
  if (!out.trim()) throw Object.assign(new Error('腾讯翻译返回空结果'), { status: 502, code: 'empty' });
  return out;
}

/* ------------------------------------------------------------------ */
/* 火山翻译（免费网页版）                                               */
/* ------------------------------------------------------------------ */
async function oneVolc(text) {
  const lang = LANG.volc;
  const j = await httpJson(
    'https://translate.volcengine.com/crx/translate/v1/',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://translate.volcengine.com',
        referer: 'https://translate.volcengine.com/',
      },
      body: JSON.stringify({ source_language: lang.from, target_language: lang.to, text }),
    },
    { timeout: timeoutFor('volc'), what: '火山翻译' }
  );
  if (j?.base_resp?.status_code !== 0) {
    throw Object.assign(new Error(`火山翻译返回 ${j?.base_resp?.status_code ?? '未知'}`), {
      status: 502,
      code: 'upstream_error',
    });
  }
  if (typeof j.translation !== 'string' || !j.translation.trim()) {
    throw Object.assign(new Error('火山翻译返回空结果'), { status: 502, code: 'empty' });
  }
  return j.translation;
}

/* ------------------------------------------------------------------ */
/* DeepLX                                                              */
/* ------------------------------------------------------------------ */
async function oneDeepLX(text, cfg) {
  const lang = LANG.deeplx;
  const url = cfg.baseUrl || 'http://127.0.0.1:1188/translate';
  const headers = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;

  const j = await httpJson(
    url,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ text, source_lang: lang.from, target_lang: lang.to }),
    },
    { timeout: timeoutFor('deeplx'), what: 'DeepLX' }
  );
  if (j?.code !== undefined && j.code !== 200) {
    throw Object.assign(new Error(`DeepLX 返回 ${j.code}${j.message ? '：' + j.message : ''}`), {
      status: 502,
      code: 'upstream_error',
    });
  }
  if (typeof j?.data !== 'string' || !j.data.trim()) {
    throw Object.assign(new Error('DeepLX 返回格式异常：缺少译文'), { status: 502, code: 'bad_format' });
  }
  return j.data;
}

/* ------------------------------------------------------------------ */
/* DeepL 官方（原生批量）                                               */
/* ------------------------------------------------------------------ */
async function callDeepL(texts, cfg) {
  if (!cfg.apiKey) throw Object.assign(new Error('缺少 DeepL Auth Key'), { status: 400, code: 'missing_api_key' });
  const base = cfg.baseUrl || 'https://api-free.deepl.com';
  const j = await httpJson(
    deepLTranslateUrl(base),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `DeepL-Auth-Key ${cfg.apiKey}` },
      body: JSON.stringify({ text: texts, source_lang: 'EN', target_lang: cfg.model || 'ZH' }),
    },
    { timeout: timeoutFor('deepl'), what: 'DeepL' }
  );
  if (!Array.isArray(j?.translations) || j.translations.length !== texts.length) {
    throw Object.assign(new Error('DeepL 返回条数与请求不一致'), { status: 502, code: 'bad_format', retryable: true });
  }
  return j.translations.map((t) => String(t.text || '').trim());
}

/* ------------------------------------------------------------------ */
/* 百度翻译开放平台                                                    */
/* ------------------------------------------------------------------ */
async function oneBaidu(text, cfg) {
  if (!cfg.appId || !cfg.apiKey) {
    throw Object.assign(new Error('百度翻译需要 APP ID 与密钥'), { status: 400, code: 'missing_api_key' });
  }
  const lang = LANG.baidu;
  const salt = String(Date.now());
  const sign = crypto.createHash('md5').update(cfg.appId + text + salt + cfg.apiKey).digest('hex');
  const body = new URLSearchParams({ q: text, from: lang.from, to: lang.to, appid: cfg.appId, salt, sign });

  const j = await httpJson(
    'https://fanyi-api.baidu.com/api/trans/vip/translate',
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    },
    { timeout: timeoutFor('baidu'), what: '百度翻译' }
  );
  if (j?.error_code) {
    throw Object.assign(new Error(`百度翻译错误 ${j.error_code}：${j.error_msg || ''}`), {
      status: j.error_code === '54003' ? 429 : 502,
      code: 'upstream_error',
    });
  }
  const out = (j?.trans_result || []).map((r) => r.dst).join('\n');
  if (!out.trim()) throw Object.assign(new Error('百度翻译返回空结果'), { status: 502, code: 'empty' });
  return out;
}

/* ------------------------------------------------------------------ */
/* MyMemory                                                            */
/* ------------------------------------------------------------------ */
async function oneMyMemory(text, cfg) {
  const url =
    'https://api.mymemory.translated.net/get?langpair=en|zh-CN&q=' + encodeURIComponent(text.slice(0, 480)) +
    (cfg.apiKey ? '&de=' + encodeURIComponent(cfg.apiKey) : '');
  const j = await httpJson(url, { method: 'GET' }, { timeout: timeoutFor('mymemory'), what: 'MyMemory' });
  const out = j?.responseData?.translatedText || '';
  if (!out.trim()) throw Object.assign(new Error('MyMemory 返回空结果'), { status: 502, code: 'empty' });
  return out;
}

/* ------------------------------------------------------------------ */
/* 批量 / 单条分发                                                      */
/* ------------------------------------------------------------------ */
const ONE_BY_ONE = {
  google: oneGoogle,
  yandex: oneYandex,
  tencent: oneTencent,
  volc: oneVolc,
  deeplx: oneDeepLX,
  baidu: oneBaidu,
  mymemory: oneMyMemory,
};

async function callProvider(texts, cfg) {
  switch (cfg.kind) {
    case 'openai':
      return callOpenAI(texts, cfg);
    case 'gemini':
      return callGemini(texts, cfg);
    case 'claude':
      return callClaude(texts, cfg);
    case 'microsoft':
      return callMicrosoft(texts, cfg);
    case 'deepl':
      return callDeepL(texts, cfg);
    case 'chain':
      return callChain(texts, cfg);
    default: {
      const one = ONE_BY_ONE[cfg.kind];
      if (!one) throw Object.assign(new Error(`未知的翻译服务：${cfg.provider}`), { status: 400 });
      const out = [];
      for (const t of texts) out.push(await one(t, cfg));
      return out;
    }
  }
}

/* ------------------------------------------------------------------ */
/* 免费服务自动回退链                                                   */
/* ------------------------------------------------------------------ */
const cooldown = new Map(); // provider -> 到期时间戳
const COOLDOWN_MS = 60000;

async function callChain(texts, cfg) {
  const members = getProvider('free').chain.slice();
  const now = Date.now();
  const alive = members.filter((m) => (cooldown.get(m) || 0) <= now);
  const order = alive.length ? alive : members; // 全部冷却中也硬着头皮试一遍

  const errors = [];
  for (const m of order) {
    try {
      const sub = normalizeConfig({ provider: m });
      return await callProvider(texts, sub);
    } catch (e) {
      cooldown.set(m, Date.now() + COOLDOWN_MS);
      errors.push(`${getProvider(m).label}: ${e.message}`);
      if (e.status === 400) break; // 配置类错误，换一家也没用
    }
  }
  throw Object.assign(new Error(`免费翻译全部失败 —— ${errors.join('；')}`), { status: 502, code: 'chain_failed' });
}

/* ------------------------------------------------------------------ */
/* JSON 解析（含二分降级）                                              */
/* ------------------------------------------------------------------ */
/** 容错 JSON 解析：先把字符串字面量里的裸换行/制表符转义、去尾逗号，再交给 JSON.parse */
function escapeRawControlsInJson(s) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (esc) {
      out += ch;
      esc = false;
      continue;
    }
    if (ch === '\\') {
      out += ch;
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      out += ch;
      continue;
    }
    if (inStr) {
      if (ch === '\n') {
        out += '\\n';
        continue;
      }
      if (ch === '\r') {
        out += '\\r';
        continue;
      }
      if (ch === '\t') {
        out += '\\t';
        continue;
      }
    }
    out += ch;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function parseJsonLenient(raw) {
  try {
    return JSON.parse(raw);
  } catch {}
  try {
    return JSON.parse(escapeRawControlsInJson(raw));
  } catch {
    return null;
  }
}

function normalizeTranslationItem(x) {
  if (typeof x === 'string') return x.trim();
  if (x && typeof x === 'object') {
    const v = x.zh ?? x.translation ?? x.text ?? x.target ?? x.content;
    return typeof v === 'string' ? v.trim() : '';
  }
  return String(x ?? '').trim();
}

function parseTranslations(content, n) {
  const raw = String(content || '').trim();
  if (!raw || !n) return null;

  const sources = [raw];
  const fences = raw.match(/```(?:json)?\s*([\s\S]*?)```/g) || [];
  for (const f of fences) sources.push(f.replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim());

  for (const src of sources) {
    // 1. <<<SEG i>>> 分隔协议（允许前言、乱序、代码块包裹）
    if (src.includes('<<<SEG')) {
      const re = /<<<SEG\s*(\d+)\s*>>>\s*([\s\S]*?)(?=\s*<<<SEG\s*\d+\s*>>>|$)/g;
      const byIdx = new Map();
      let m;
      while ((m = re.exec(src))) {
        const idx = Number(m[1]);
        const txt = m[2].replace(/```$/g, '').trim();
        if (!byIdx.has(idx)) byIdx.set(idx, txt);
      }
      const oneBased = Array.from({ length: n }, (_, i) => byIdx.get(i + 1));
      if (oneBased.every((v) => typeof v === 'string' && v)) return oneBased;
      const zeroBased = Array.from({ length: n }, (_, i) => byIdx.get(i));
      if (zeroBased.every((v) => typeof v === 'string' && v)) return zeroBased;
    }

    // 2. JSON 协议（含容错修复）
    const tryArray = (arr) => {
      if (!Array.isArray(arr) || !arr.length) return null;
      if (arr.length !== n && !(n === 1 && arr.length > 1)) return null;
      const out = arr.map(normalizeTranslationItem);
      if (n === 1 && out.length > 1) return [out.filter(Boolean).join('\n')].filter(Boolean);
      if (out.length !== n || !out.some(Boolean)) return null;
      return out;
    };

    const candidates = [];
    const addCandidate = (str) => {
      if (!str || candidates.includes(str)) return;
      candidates.push(str);
      const val = parseJsonLenient(str);
      if (val !== null && val !== undefined) candidates.push({ __parsed: val });
    };
    const oS = src.indexOf('{');
    const oE = src.lastIndexOf('}');
    if (oS >= 0 && oE > oS) addCandidate(src.slice(oS, oE + 1));
    const aS = src.indexOf('[');
    const aE = src.lastIndexOf(']');
    if (aS >= 0 && aE > aS) addCandidate(src.slice(aS, aE + 1));

    for (const c of candidates) {
      const val = c && c.__parsed !== undefined ? c.__parsed : c;
      if (typeof val === 'string' || !val) continue;
      if (Array.isArray(val)) {
        const r = tryArray(val);
        if (r) return r;
        continue;
      }
      if (typeof val === 'object') {
        for (const key of ['translations', 'result', 'results', 'data', 'output']) {
          const r = tryArray(val[key]);
          if (r) return r;
        }
        for (const v of Object.values(val)) {
          const r = tryArray(v);
          if (r) return r;
        }
      }
    }

    // 3. 纯编号行兜底（无标记、非 JSON 时）
    const lines = src
      .replace(/^\s*\d+\s*[.、)]\s*/, '')
      .split(/\n\s*\d+\s*[.、)]\s*/g)
      .map((p) => p.trim())
      .filter(Boolean);
    if (lines.length === n) return lines;
  }
  return null;
}

async function callWithRecovery(texts, cfg, depth = 0) {
  try {
    return await callProvider(texts, cfg);
  } catch (e) {
    const canSplit = texts.length > 1 && depth < 3 && (e.retryable || e.code === 'bad_format');
    if (!canSplit) throw e;
    const mid = Math.ceil(texts.length / 2);
    const a = await callWithRecovery(texts.slice(0, mid), cfg, depth + 1);
    const b = await callWithRecovery(texts.slice(mid), cfg, depth + 1);
    return [...a, ...b];
  }
}

/* ------------------------------------------------------------------ */
/* 对外入口                                                            */
/* ------------------------------------------------------------------ */
async function translateTexts(texts, rawCfg, opts = {}) {
  const cfg = normalizeConfig(rawCfg);
  const tag = cacheTag(cfg);
  const fresh = Boolean(opts.fresh);
  const results = new Array(texts.length).fill(null);
  const todo = [];
  let cached = 0;

  texts.forEach((t, i) => {
    const key = sha1(tag + '\u0000' + t);
    // fresh：跳过缓存重新调用模型，成功后用新译文覆盖缓存
    const hit = fresh ? null : store.getTranslation(key);
    if (hit) {
      results[i] = hit;
      cached++;
    } else {
      todo.push({ i, t, key });
    }
  });

  let failed = 0;
  let lastError = null;
  if (todo.length) {
    const BATCH = cfg.kind === 'openai' || cfg.kind === 'gemini' || cfg.kind === 'claude' ? 8 : 6;
    // 鉴权/欠费/地址或模型错误/限流与具体段落无关，命中立即停止；400 先逐条隔离坏段，整批全 400 后熔断防放大
    const GLOBAL_FATAL = new Set([401, 402, 403, 404, 429]);
    const SINGLE_FATAL = new Set([400, 401, 402, 403, 404, 429]);
    let badRequestLocked = false;

    for (let s = 0; s < todo.length; s += BATCH) {
      const slice = todo.slice(s, s + BATCH);
      try {
        const zh = await callWithRecovery(slice.map((x) => x.t), cfg);
        slice.forEach((item, k) => {
          const val = (zh[k] || '').trim();
          if (val) {
            results[item.i] = val;
            store.setTranslation(item.key, val);
          } else failed++;
        });
      } catch (e) {
        lastError = e;
        if (GLOBAL_FATAL.has(Number(e?.status)) || (badRequestLocked && e?.status === 400)) throw e;
        if (slice.length === 1) throw e;
        // 整批失败：逐条再试，避免一条坏数据拖垮整批
        let recovered = 0;
        for (const item of slice) {
          try {
            const [one] = await callWithRecovery([item.t], cfg, 3);
            if (one?.trim()) {
              recovered++;
              results[item.i] = one.trim();
              store.setTranslation(item.key, one.trim());
            } else failed++;
          } catch (e2) {
            lastError = e2;
            if (SINGLE_FATAL.has(Number(e2?.status))) throw e2;
            failed++;
          }
        }
        if (recovered === 0 && slice.every((item) => results[item.i] === null)) badRequestLocked = true;
      }
    }
  }

  const stats = { cached, fresh: results.filter(Boolean).length - cached, failed };
  if (!results.some(Boolean) && todo.length) {
    // 把最后一个真实错误抛给前端（欠费/超时/模型报错等），不要只剩一句模糊的「全部段落翻译失败」
    if (lastError) throw lastError;
    throw Object.assign(new Error('全部段落翻译失败'), { status: 502, code: 'all_failed' });
  }
  return { translations: results, stats, errorSample: lastError?.message || '' };
}

async function testConnection(rawCfg) {
  const cfg = normalizeConfig(rawCfg);
  const t0 = Date.now();
  const [out] = await callWithRecovery(['The proposed method significantly improves retrieval accuracy.'], cfg);
  return { ok: true, sample: out, ms: Date.now() - t0, provider: cfg.provider, model: cfg.model };
}

/* ------------------------------------------------------------------ */
/* 通用对话（AI 分段用）：只支持大模型类服务                             */
/* ------------------------------------------------------------------ */

/** 从 OpenAI 兼容响应提取正文：兼容字符串 content、分段数组 content、网关多套一层 data 等 */
function extractOpenAiReply(j) {
  const root = j && Array.isArray(j.choices) ? j : j?.data && Array.isArray(j.data.choices) ? j.data : j;
  const choice = root?.choices?.[0] || {};
  const msg = choice.message || choice.delta || {};
  const c = msg.content;
  let text = '';
  if (typeof c === 'string') {
    text = c;
  } else if (Array.isArray(c)) {
    text = c
      .filter((p) => typeof p === 'string' || (p && typeof p.text === 'string' && p.type !== 'reasoning' && p.type !== 'thinking'))
      .map((p) => (typeof p === 'string' ? p : p.text))
      .join('');
  } else if (c && typeof c === 'object' && typeof c.text === 'string') {
    text = c.text;
  } else if (typeof choice.text === 'string') {
    text = choice.text;
  }
  const reasoning = msg.reasoning_content || msg.reasoning || '';
  const finishReason = choice.finish_reason || choice.finishReason || '';
  return { text, reasoning: String(reasoning || ''), finishReason: String(finishReason || ''), usage: j?.usage || root?.usage || null };
}

function makeEmptyChatError({ model, finishReason, reasoning, usage, lastText }) {
  let hint = '';
  if (finishReason === 'length' || (!reasoning && !lastText)) {
    const rt = usage?.completion_tokens_details?.reasoning_tokens;
    hint = reasoning
      ? `模型只输出了思考过程、正文为空（可能 max_tokens 被推理思考耗尽${rt ? `，思考 token ${rt}` : ''}，finish_reason=${finishReason || 'length'}）`
      : `模型返回空正文（finish_reason=${finishReason || '未知'}）`;
  } else {
    hint = '模型多次返回无法解析的 JSON 结果';
  }
  const peek = String(lastText || '').replace(/\s+/g, ' ').slice(0, 140);
  return Object.assign(new Error(`${hint}${peek ? `；末次输出片段：${peek}` : ''}（模型 ${model || '未知'}）`), {
    status: 502,
    code: 'empty_or_bad_completion',
    retryable: true,
  });
}

/** 针对上游 400 参数报错做最小修改；返回是否真的改动了请求体（没改动则不盲目重试） */
function adjustChatBodyFor400(body, err) {
  const msg = String(err?.message || '');
  if (err?.upstreamStatus !== 400 && err?.status !== 400) return false;
  if (/response_format|json_object|json mode|response mime/i.test(msg) && body.response_format) {
    delete body.response_format;
    return true;
  }
  if (/max_tokens|max_completion_tokens/i.test(msg) && (body.max_tokens != null || body.max_completion_tokens != null)) {
    if (body.max_tokens != null && /max_completion_tokens|not support|unsupported|unrecognized|extra_forbidden|invalid parameter/i.test(msg)) {
      body.max_completion_tokens = body.max_tokens;
      delete body.max_tokens;
    } else if (body.max_completion_tokens != null && /\bmax_tokens\b/.test(msg.replace(/max_completion_tokens/g, ''))) {
      body.max_tokens = body.max_completion_tokens;
      delete body.max_completion_tokens;
    } else {
      return false;
    }
    return true;
  }
  if (/thinking|enable_thinking|chat_template_kwargs|reasoning_effort|reasoning/i.test(msg)) {
    let changed = false;
    for (const k of ['thinking', 'enable_thinking', 'chat_template_kwargs', 'reasoning_effort']) {
      if (k in body) {
        delete body[k];
        changed = true;
      }
    }
    if (changed) return true;
  }
  if (shouldRetryWithoutSampling(err) && ('temperature' in body || 'top_p' in body)) {
    delete body.temperature;
    delete body.top_p;
    return true;
  }
  return false;
}

async function chatComplete({ system, user, cfg: rawCfg, maxTokens = 4096, validate = null }) {
  const cfg = normalizeConfig(rawCfg);

  if (cfg.kind === 'openai') {
    if (!cfg.baseUrl) throw Object.assign(new Error('缺少接口地址（Base URL）'), { status: 400, code: 'missing_base_url' });
    const meta = getProvider(cfg.provider);
    if (meta?.needsKey !== false && !cfg.apiKey) {
      throw Object.assign(new Error('缺少 API Key，请在「设置」里填写。'), { status: 400, code: 'missing_api_key' });
    }
    const headers = { 'content-type': 'application/json' };
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    const url = chatCompletionsUrl(cfg.baseUrl);

    const makeMessages = (strict) => [
      { role: 'system', content: system },
      {
        role: 'user',
        content: strict
          ? `${user}\n\n再次强调：只输出紧凑的 JSON 对象本身，不要 markdown 代码块、不要思考过程或解释。`
          : user,
      },
    ];

    let body = {
      model: cfg.model,
      temperature: 0,
      stream: false,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
      messages: makeMessages(false),
    };
    applyThinkingOff(body, cfg.disableThinking, cfg.model);

    // 总 HTTP 调用次数上限 8 次：参数兼容重试与「空正文/思考耗尽预算/非法 JSON」重试共用预算，防放大
    let budgetRounds = 0;
    let thinkingRejected = false;
    let lastReply = { text: '', reasoning: '', finishReason: '', usage: null };
    for (let attempt = 0; attempt < 8; attempt++) {
      let j;
      try {
        j = await postChatCompletions(url, headers, body, 180000, '大模型服务');
      } catch (err) {
        // 参数类 400（temperature/response_format/max_tokens/thinking 不支持）按报错定向去参后重试
        const hadThinkingKeys = Boolean(body.thinking || body.enable_thinking || body.chat_template_kwargs || body.reasoning_effort);
        if (adjustChatBodyFor400(body, err)) {
          if (hadThinkingKeys && !body.thinking && !body.enable_thinking && !body.chat_template_kwargs && !body.reasoning_effort) {
            thinkingRejected = true;
          }
          continue;
        }
        throw err;
      }

      const reply = extractOpenAiReply(j);
      lastReply = reply;
      const text = String(reply.text || '').trim();
      const valid = Boolean(text) && (!validate || validate(text));
      if (valid) return text;

      // 还能再试时：加大输出预算；若是推理模型思考耗尽或空响应，顺便尝试显式关闭思考
      budgetRounds += 1;
      const curBudget = Number(body.max_tokens || body.max_completion_tokens) || maxTokens;
      const nextBudget = Math.min(16384, Math.max(curBudget * 2, maxTokens * 2, 8192));
      if ('max_completion_tokens' in body && !('max_tokens' in body)) body.max_completion_tokens = nextBudget;
      else body.max_tokens = nextBudget;

      if ((!text || /length/i.test(reply.finishReason)) && !thinkingRejected) {
        applyThinkingOff(body, true, cfg.model);
      }
      body.messages = makeMessages(budgetRounds >= 1);
    }

    throw makeEmptyChatError({
      model: cfg.model,
      finishReason: lastReply.finishReason,
      reasoning: lastReply.reasoning,
      usage: lastReply.usage,
      lastText: lastReply.text,
    });
  }

  if (cfg.kind === 'gemini') {
    if (!cfg.apiKey) throw Object.assign(new Error('缺少 Gemini API Key'), { status: 400, code: 'missing_api_key' });
    const model = cfg.model || 'gemini-2.0-flash';
    const base = cfg.baseUrl || 'https://generativelanguage.googleapis.com/v1beta';
    const url = base.includes('{model}')
      ? base.replace(/\{model\}/g, encodeURIComponent(model)).replace(/\{key\}/g, encodeURIComponent(cfg.apiKey))
      : `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
    const generationConfig = { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: Math.max(maxTokens, 4096) };
    if (cfg.disableThinking) generationConfig.thinkingConfig = { thinkingBudget: 0 };
    let lastText = '';
    let lastReason = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      const callGen = () =>
        httpJson(
          url,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: system }] },
              contents: [{ role: 'user', parts: [{ text: user }] }],
              generationConfig,
            }),
          },
          { timeout: 180000, what: 'Gemini' }
        );
      let j;
      try {
        j = await callGen();
      } catch (err) {
        if (generationConfig.thinkingConfig && /thinking/i.test(String(err?.message || ''))) {
          delete generationConfig.thinkingConfig;
          j = await callGen();
        } else if (shouldRetryWithoutSampling(err)) {
          delete generationConfig.temperature;
          j = await callGen();
        } else {
          throw err;
        }
      }
      if (j.promptFeedback?.blockReason) {
        throw Object.assign(new Error(`Gemini 拒绝了该页内容（${j.promptFeedback.blockReason}）`), { status: 502, code: 'gemini_blocked' });
      }
      const cand = j.candidates?.[0] || {};
      const parts = cand.content?.parts || [];
      const finalParts = parts.filter((p) => p && !p.thought);
      // 只含 thought 片段说明输出预算被思考耗尽，不把思考链误当正文
      lastText = (finalParts.length ? finalParts : []).map((p) => p.text || '').join('');
      lastReason = cand.finishReason || '';
      const t = lastText.trim();
      if (t && (!validate || validate(t))) return lastText;
      generationConfig.maxOutputTokens = Math.min(32768, generationConfig.maxOutputTokens * 2);
    }
    throw makeEmptyChatError({ model, finishReason: lastReason, reasoning: '', lastText });
  }

  if (cfg.kind === 'claude') {
    if (!cfg.apiKey) throw Object.assign(new Error('缺少 Claude API Key'), { status: 400, code: 'missing_api_key' });
    const url = claudeMessagesUrl(cfg.baseUrl || 'https://api.anthropic.com');
    const headers = { 'content-type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' };
    const payload = {
      model: cfg.model || 'claude-3-5-haiku-latest',
      max_tokens: Math.max(maxTokens, 4096),
      temperature: 0,
      system,
      messages: [{ role: 'user', content: user }],
    };
    const callOnce = () => httpJson(url, { method: 'POST', headers, body: JSON.stringify(payload) }, { timeout: 180000, what: 'Claude' });
    let lastText = '';
    let lastReason = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      let j;
      try {
        j = await callOnce();
      } catch (err) {
        if (!shouldRetryWithoutSampling(err)) throw err;
        delete payload.temperature;
        j = await callOnce();
      }
      lastText = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
      lastReason = j.stop_reason || '';
      const t = lastText.trim();
      if (t && (!validate || validate(t))) return lastText;
      payload.max_tokens = Math.min(16384, payload.max_tokens * 2);
    }
    throw makeEmptyChatError({ model: payload.model, finishReason: lastReason, reasoning: '', lastText });
  }
  throw Object.assign(new Error('AI 分段需要大模型服务（DeepSeek / Gemini / Claude / OpenAI 等），当前选的是机器翻译接口。'), {
    status: 400,
    code: 'unsupported_provider',
  });
}

export { translateTexts, testConnection, listModels, normalizeConfig, chatComplete, parseTranslations, chatCompletionsUrl, claudeMessagesUrl, deepLTranslateUrl, modelsListUrl };
