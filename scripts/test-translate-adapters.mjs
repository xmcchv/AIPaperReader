/**
 * 翻译协议适配层集成测试（本地假 OpenAI 服务器，不访问外部网络，不触碰真实数据目录）。
 *
 *   node scripts/test-translate-adapters.mjs
 *
 * 覆盖：
 *  - Base URL 误填完整 /chat/completions 端点时去重拼接
 *  - 上游 402 欠费 / 401 鉴权 / 404 模型或地址错的状态码与中文提示透传，且不放大请求
 *  - temperature 参数不被推理模型接受时自动去参重试成功
 *  - 全部失败时抛真实底层错误原因（而不是干巴巴的「全部段落翻译失败」）
 *  - 批量格式/服务偶发失败时逐条重试仍能恢复译文
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-adapters-'));
process.env.PAPERLENS_HOME = home;
process.env.PAPERLENS_CONFIG = path.join(home, 'config.json');
process.env.PAPERLENS_DATA_DIR = path.join(home, 'data');
process.env.KGRAPH_CONFIG = path.join(home, 'kgraph.json');
process.env.PAPERLENS_PASSPHRASE = '';
process.env.KGRAPH_PASSPHRASE = '';
// 清空可能干扰的环境变量 Key
delete process.env.OPENAI_API_KEY;
delete process.env.DEEPSEEK_API_KEY;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

let scenario = 'normal';
const requests = [];

function segCount(prompt) {
  const m = String(prompt || '').match(/<<<SEG \d+>>>/g);
  return m ? m.length : 1;
}

function replyOk(res, n) {
  const zh = Array.from({ length: n }, (_, i) => `第${i + 1}段中文译文`);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ translations: zh }) } }] }));
}

const server = http.createServer(async (req, res) => {
  const body = await readBody(req);
  requests.push({ path: req.url, body, method: req.method, headers: req.headers });

  if (req.method === 'GET' && ['models-openai', 'models-claude', 'models-gemini'].includes(scenario)) {
    const u = new URL(req.url, 'http://localhost');
    if (scenario === 'models-openai') {
      if (req.headers.authorization !== 'Bearer sk-models-key') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-reasoner' }, { id: 'deepseek-chat' }, { id: 'deepseek-chat' }] }));
      return;
    }
    if (scenario === 'models-claude') {
      if (req.headers['x-api-key'] !== 'sk-ant-test' || !req.headers['anthropic-version']) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (!u.searchParams.get('after_id')) {
        res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }], has_more: true, last_id: 'claude-sonnet-4-5' }));
      } else {
        res.end(JSON.stringify({ data: [{ id: 'claude-haiku-4-5' }], has_more: false }));
      }
      return;
    }
    if (scenario === 'models-gemini') {
      if (u.searchParams.get('key') !== 'gemini-test-key') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (!u.searchParams.get('pageToken')) {
        res.end(JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
          ],
          nextPageToken: 'p2',
        }));
      } else {
        res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }] }));
      }
      return;
    }
  }

  const n = segCount(body.messages?.[1]?.content);

  if (scenario === 'reject-temp') {
    if (body.temperature !== undefined) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unsupported parameter: temperature' } }));
      return;
    }
    replyOk(res, n);
    return;
  }
  if (scenario === 'err-402') {
    res.writeHead(402, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Insufficient Balance' } }));
    return;
  }
  if (scenario === 'err-401') {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
    return;
  }
  if (scenario === 'err-404') {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Model not found' } }));
    return;
  }
  if (scenario === 'socket-drop') {
    req.socket.destroy();
    return;
  }
  if (scenario === 'batch-only-fails') {
    // 批量多条必失败，单条调用必成功：验证逐条降级重试
    if (n > 1) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'batch size too large' } }));
      return;
    }
    replyOk(res, n);
    return;
  }
  if (scenario === 'reject-thinking-params') {
    if (body.thinking || body.enable_thinking || body.chat_template_kwargs) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unsupported parameter: thinking / enable_thinking / chat_template_kwargs' } }));
      return;
    }
    replyOk(res, n);
    return;
  }
  replyOk(res, n);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

try {
  const {
    translateTexts,
    chatCompletionsUrl,
    claudeMessagesUrl,
    deepLTranslateUrl,
    modelsListUrl,
    listModels,
  } = await import('../server/translate/translate.mjs');

  // 1. URL 规范化纯函数断言
  assert(
    chatCompletionsUrl('https://api.deepseek.com/v1/') === 'https://api.deepseek.com/v1/chat/completions',
    'chatCompletionsUrl 常规地址拼接错误',
  );
  assert(
    chatCompletionsUrl('https://api.deepseek.com/v1/chat/completions') === 'https://api.deepseek.com/v1/chat/completions',
    'chatCompletionsUrl 完整 endpoint 不应重复拼接',
  );
  assert(claudeMessagesUrl('https://api.anthropic.com/v1') === 'https://api.anthropic.com/v1/messages', 'claude /v1 拼接错误');
  assert(
    claudeMessagesUrl('https://api.anthropic.com/v1/messages') === 'https://api.anthropic.com/v1/messages',
    'claude 完整 messages 地址不应重复拼接',
  );
  assert(
    deepLTranslateUrl('https://api-free.deepl.com/v2/translate') === 'https://api-free.deepl.com/v2/translate',
    'deepl 完整 translate 地址不应重复拼接',
  );
  console.log('  ok 1. 端点 URL 规范化（兼容误填完整 endpoint）');

  const baseCfg = {
    provider: 'custom',
    baseUrl: `${origin}/v1/chat/completions`, // 故意填完整 endpoint，测试去重
    model: 'test-model',
    apiKey: 'sk-local-fake',
  };

  // 2. temperature 被拒绝时自动去参重试成功，且 URL 未双重拼接
  scenario = 'reject-temp';
  requests.length = 0;
  const rTemp = await translateTexts(['Alpha beta', 'Gamma delta'], baseCfg, { fresh: true });
  assert(rTemp.translations.length === 2 && rTemp.translations[0].includes('译文'), '去 temperature 重试后应返回译文');
  assert(requests.length === 2, `应恰好请求 2 次（首次 400 + 去参重试），实际 ${requests.length}`);
  assert(requests.every((r) => r.path === '/v1/chat/completions'), `请求路径不应重复拼接，实际 ${JSON.stringify(requests.map((r) => r.path))}`);
  assert(requests[0].body.temperature !== undefined && requests[1].body.temperature === undefined, '重试请求应已去掉 temperature');
  console.log('  ok 2. temperature 不支持时自动去参重试 + 完整 Base URL 去重拼接');

  // 3. 402 欠费 / 401 鉴权 / 404 模型或地址错误：透传真实状态码与中文原因，不放大逐条请求
  for (const [sc, wantStatus, wantCode, wantText] of [
    ['err-402', 402, 'insufficient_balance', '余额不足'],
    ['err-401', 401, 'auth_failed', '鉴权失败'],
    ['err-404', 404, 'not_found', '模型'],
  ]) {
    scenario = sc;
    requests.length = 0;
    let caught = null;
    try {
      await translateTexts(['A', 'B', 'C'], baseCfg, { fresh: true });
    } catch (e) {
      caught = e;
    }
    assert(caught, `${sc} 应抛错`);
    assert(caught.status === wantStatus && caught.code === wantCode, `${sc} 状态码/错误码错误：${caught.status}/${caught.code}`);
    assert(caught.message.includes(wantText), `${sc} 错误消息应含「${wantText}」，实际：${caught.message}`);
    assert(requests.length === 1, `${sc} 不应放大重试次数，实际请求了 ${requests.length} 次`);
  }
  console.log('  ok 3. 402/401/404 精确状态码与中文原因透传，且零请求放大');

  // 4. 网络连接失败（socket 直接断开）：全部失败时抛真实连接错误而非笼统「全部段落翻译失败」
  scenario = 'socket-drop';
  let netErr = null;
  try {
    await translateTexts(['Alpha', 'Beta'], baseCfg, { fresh: true });
  } catch (e) {
    netErr = e;
  }
  assert(netErr, '网络断开应抛错');
  assert(netErr.message.includes('无法连接') || netErr.message.includes('超时'), `应透出真实网络原因，实际：${netErr.message}`);
  assert(!netErr.message.includes('全部段落翻译失败'), `不应吞掉真实原因，实际：${netErr.message}`);
  console.log('  ok 4. 全失败透出真实底层错误原因（网络断开详情可见）');

  // 5. 批量失败但单条正常：逐条降级恢复全部译文
  scenario = 'batch-only-fails';
  const rSplit = await translateTexts(['Solo one', 'Solo two'], baseCfg, { fresh: true });
  assert(rSplit.stats.failed === 0 && rSplit.translations.every(Boolean), '逐条降级应恢复全部译文');
  console.log('  ok 5. 批量报错时逐条降级仍能恢复译文');

  // 6. 拉取模型列表：URL 规范化 + 三种协议鉴权/分页/去重过滤
  assert(
    modelsListUrl('openai', 'https://api.deepseek.com/v1/chat/completions') === 'https://api.deepseek.com/v1/models',
    'openai 完整 chat/completions 地址应推导为 /models',
  );
  assert(
    modelsListUrl('claude', 'https://api.anthropic.com/v1/messages') === 'https://api.anthropic.com/v1/models',
    'claude messages 地址应推导为 /v1/models',
  );
  assert(
    modelsListUrl('gemini', 'https://generativelanguage.googleapis.com/v1beta') === 'https://generativelanguage.googleapis.com/v1beta/models',
    'gemini 默认基址应推导为 /v1beta/models',
  );

  scenario = 'models-openai';
  requests.length = 0;
  const mOpen = await listModels({ provider: 'custom', baseUrl: `${origin}/v1/chat/completions`, apiKey: 'sk-models-key' });
  assert(mOpen.count === 2 && mOpen.models.join(',') === 'deepseek-chat,deepseek-reasoner', 'openai 模型去重排序失败：' + JSON.stringify(mOpen));
  assert(requests.length === 1 && requests[0].path === '/v1/models', 'openai models 请求路径错误：' + JSON.stringify(requests.map((r) => r.path)));

  scenario = 'models-claude';
  requests.length = 0;
  const mClaude = await listModels({ provider: 'claude', baseUrl: `${origin}/v1`, apiKey: 'sk-ant-test' });
  assert(
    mClaude.count === 2 && mClaude.models.includes('claude-sonnet-4-5') && mClaude.models.includes('claude-haiku-4-5'),
    'claude 分页拉取失败：' + JSON.stringify(mClaude),
  );
  assert(requests.length === 2, 'claude 应翻页请求 2 次，实际 ' + requests.length);

  scenario = 'models-gemini';
  requests.length = 0;
  const mGem = await listModels({ provider: 'gemini', baseUrl: `${origin}/v1beta`, apiKey: 'gemini-test-key' });
  assert(mGem.models.join(',') === 'gemini-2.5-flash,gemini-2.5-pro', 'gemini 应去掉 models/ 前缀并过滤非生成模型：' + JSON.stringify(mGem));
  assert(requests.length === 2, 'gemini 应翻页请求 2 次，实际 ' + requests.length);
  console.log('  ok 6. 三种协议模型列表拉取（端点推导 / 鉴权头 / 分页 / 去重过滤）');

  // 7. 关闭思考开关作用于批量翻译：首轮直接带关闭参数；网关不支持时自动去参成功
  scenario = 'default';
  requests.length = 0;
  await translateTexts(['No thinking first call test'], { ...baseCfg, disableThinking: true }, { fresh: true });
  assert(requests.length === 1, '支持关闭思考参数时不应多请求');
  assert(requests[0].body.thinking?.type === 'disabled' && requests[0].body.enable_thinking === false, '翻译首轮请求应带关闭思考参数');

  scenario = 'reject-thinking-params';
  requests.length = 0;
  const rNoThink = await translateTexts(['Gateway rejects thinking params test'], { ...baseCfg, disableThinking: true }, { fresh: true });
  assert(rNoThink.translations[0]?.includes('译文'), '网关拒绝思考参数后应自动去参恢复翻译');
  assert(requests.length === 2 && !requests[1].body.thinking, `应只重试一次且第二次去掉思考参数，实际 ${requests.length} 次`);
  console.log('  ok 7. 关闭思考开关作用于批量翻译（首轮携带 + 不支持自动去参）');
} finally {
  await new Promise((resolve) => server.close(resolve));
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* SQLite 句柄释放延迟时交给系统清理临时目录 */
  }
}
