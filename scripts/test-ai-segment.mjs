/**
 * AI 分段后端（segment.mjs）与前后端衔接集成测试。
 * 使用隔离临时目录与本地假模型服务器，不访问外网、不触碰真实论文库。
 *
 * 覆盖：
 *  1. 未知/旧类型 annotation 一律归 skip，绝不默认当 body；显式 skip 保留、漏行缝隙填 auto 且不重叠
 *  2. 整页塞给一个超大 body 组的退化输出判为无效（返回 null 让前端回退规则切块）
 *  3. 提示词序号重编为连续 1..M，J/H/N 等版式特征写入正确
 *  4. segmentPage 调模型 + segv3 缓存（第二次命中缓存不再请求模型）
 *  5. 与前端 extractPageLines / buildBlocksFromAiGroups 联调：正文和图注保留，skip 与图中文字不进块
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-ai-seg-'));
process.env.PAPERLENS_HOME = home;
process.env.PAPERLENS_CONFIG = path.join(home, 'config.json');
process.env.PAPERLENS_DATA_DIR = path.join(home, 'data');
process.env.KGRAPH_CONFIG = path.join(home, 'kgraph.json');
process.env.PAPERLENS_PASSPHRASE = '';
process.env.KGRAPH_PASSPHRASE = '';
delete process.env.OPENAI_API_KEY;
delete process.env.DEEPSEEK_API_KEY;

let serverHits = 0;
let nextReply = '';
let customHandler = null;
const bodiesSeen = [];

const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  serverHits += 1;
  const body = JSON.parse(raw || '{}');
  bodiesSeen.push(body);
  if (customHandler) {
    customHandler(req, res, body);
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: nextReply } }] }));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

try {
  const { normalizeGroups, buildUserPrompt, segmentPage } = await import('../server/translate/segment.mjs');
  const { extractPageLines, buildBlocksFromAiGroups } = await import('../public/blocks.js');

  // 1. 类型白名单、auto 缝隙补齐、无重叠
  const g1 = normalizeGroups(
    JSON.stringify({
      groups: [
        { from: 1, to: 2, type: 'body' },
        { from: 5, to: 5, type: 'annotation' }, // 旧习惯类型 -> 必须变 skip 而非 body
        { from: 7, to: 7, type: 'caption' },
      ],
    }),
    8,
  );
  assert(g1, 'g1 不应为 null');
  const typeAt = (idx) => g1.find((g) => g.from <= idx && g.to >= idx)?.type;
  assert.equal(typeAt(1), 'body');
  assert.equal(typeAt(3), 'auto', '模型漏掉的候选行缝隙应标 auto 兜底而非丢弃或误删');
  assert.equal(typeAt(4), 'auto');
  assert.equal(typeAt(5), 'skip', '旧类型 annotation 应归 skip');
  assert.equal(typeAt(6), 'auto');
  assert.equal(typeAt(7), 'caption');
  assert.equal(typeAt(8), 'auto');
  // 覆盖恰好 1..8 且不重叠
  let cur = 1;
  for (const g of g1) {
    assert.equal(g.from, cur, '分组必须从 cursor 连续衔接');
    cur = g.to + 1;
  }
  assert.equal(cur, 9);

  // 尾逗号 + 代码围栏
  const gFence = normalizeGroups('```json\n{"groups":[{"from":1,"to":2,"type":"body",},],}\n```', 2);
  assert(gFence && gFence.length === 1 && gFence[0].type === 'body', '尾逗号与代码围栏应容错解析');

  // 未知类型绝不能变 body
  const gUnk = normalizeGroups('{"groups":[{"from":1,"to":2,"type":"weird_type"}]}', 2);
  assert(gUnk && gUnk.every((g) => g.type === 'skip'), '未知 type 必须按 skip 处理');

  // 2. 整页坍缩检测：30 行全塞进 1 个 body -> null（回退规则切块）
  const gHuge = normalizeGroups('{"groups":[{"from":1,"to":30,"type":"body"}]}', 30);
  assert.equal(gHuge, null, '整页坍缩为 1 个超大 body 应判失败回退');

  // 3. 提示词连续序号与 J 跳跃特征
  const fakeLines = [
    { i: 1, col: 'L', size: 10, x0: 50, x1: 300, yTop: 700, yBottom: 690, wRatio: 0.95, text: 'First line of a paragraph with enough words' },
    { i: 2, col: 'L', size: 10, x0: 50, x1: 300, yTop: 686, yBottom: 676, wRatio: 0.95, text: 'second line of the paragraph continues here' },
    { i: 9, col: 'L', size: 9, x0: 120, x1: 180, yTop: 650, yBottom: 641, wRatio: 0.2, text: 'Axis label', gaps: 0 },
  ];
  const prompt = buildUserPrompt(fakeLines, 1);
  assert(prompt.includes('\n3|L|9|') || /\n3\|L\|9\|[^\n]*J/.test(prompt), '第 3 行提示词序号应为连续 3 且因原始 i=2->9 跳跃带 J 特征：\n' + prompt);
  assert(!/\n9\|/.test(prompt), '不应把原始行号 9 直接当作候选序号');

  // 4. segmentPage 端到端 + 缓存
  nextReply = JSON.stringify({
    groups: [
      { from: 1, to: 2, type: 'body' },
      { from: 3, to: 3, type: 'skip' },
      { from: 5, to: 5, type: 'caption' },
    ],
  });
  const cand5 = Array.from({ length: 5 }, (_, k) => ({
    i: k + 1, col: 'L', size: 10, x0: 50, x1: 280, yTop: 700 - k * 14, yBottom: 690 - k * 14,
    text: `Line number ${k + 1} of academic text for testing`,
  }));
  const cfg = { provider: 'custom', baseUrl: `${origin}/v1`, model: 'seg-test-model', apiKey: 'sk-fake-seg' };
  const r1 = await segmentPage({ lines: cand5, columns: 1 }, cfg);
  assert.equal(serverHits, 1, '首次 segmentPage 应请求模型 1 次');
  assert.equal(r1.groups[2].type, 'auto', '候选第 4 行模型没返回，应以 auto 补齐');
  const r2 = await segmentPage({ lines: cand5, columns: 1 }, cfg);
  assert(r2.cached === true && serverHits === 1, '第二次相同输入应命中 segv3 缓存，不再请求模型');

  // 5. 前后端联调：真实合成行 -> 候选过滤 -> 模型分组 -> 块构建
  const mkItem = (str, x, base, size, width) => ({ str, transform: [size, 0, 0, size, x, base], width: width ?? str.length * size * 0.5, height: size, fontName: 'Times' });
  const items = [];
  const addWords = (txt, x, base, size = 10) => {
    let cx = x;
    for (const w of txt.split(' ')) {
      items.push(mkItem(w, cx, base, size, w.length * size * 0.45));
      cx += w.length * size * 0.45 + 4;
    }
  };
  addWords('We present a neural architecture for document understanding that learns contextual', 50, 690);
  addWords('representations of paragraphs while discarding irrelevant layout artifacts effectively.', 50, 676);
  for (const [lbl, bx, by] of [['Encoder', 90, 600], ['Decoder', 110, 580], ['Attention', 95, 560], ['Embedding', 105, 540]]) {
    items.push(mkItem(lbl, bx, by, 9, lbl.length * 4.4));
  }
  addWords('Figure 1: High level diagram of the encoder decoder framework.', 50, 516, 9.5);

  const lr = extractPageLines({ items }, 612, 792);
  const candidates = lr.lines.filter((l) => !l.skip);
  assert(candidates.some((l) => l.text.startsWith('Figure 1:')), '图注行应在候选行中');
  assert(!candidates.some((l) => l.text === 'Encoder'), '图内 Encoder 标签不应在候选行中');

  const aiGroups = [
    { from: 1, to: 2, type: 'body' },
    { from: candidates.length, to: candidates.length, type: 'caption' },
  ];
  // 中间若有被跳过的候选行由 normalizeGroups 归一化（这里候选通常只有 3 行正文/图注）
  const norm = normalizeGroups(JSON.stringify({ groups: aiGroups }), candidates.length);
  const outBlocks = buildBlocksFromAiGroups(candidates, norm, 10);
  const text = outBlocks.map((b) => b.text).join('\n');
  assert(text.includes('We present a neural architecture') && text.includes('Figure 1:'), `正文和图注应保留：${text}`);
  assert(!text.includes('Encoder') && !text.includes('Decoder'), `图内标签绝不能进最终块：${text}`);

  // 6. 推理模型思考耗尽预算导致 content 为空（finish_reason=length）-> 自动加大预算+关闭思考重试成功
  const { chatComplete } = await import('../server/translate/translate.mjs');
  const okSegJson = JSON.stringify({ groups: [{ from: 1, to: 5, type: 'body' }] });
  const lines80 = Array.from({ length: 80 }, (_, k) => ({
    i: k + 1, col: 'L', size: 10, x0: 50, yTop: 700 - k * 9, yBottom: 690 - k * 9, wRatio: 0.95,
    text: `Paragraph ${Math.floor(k / 10)} sentence ${k % 10} of dense single-column academic text.`,
  }));
  // 非 skip 行 80 行分成 8 个 body 组属于正常密页，不能被误判为整页坍缩
  const g80 = normalizeGroups(
    JSON.stringify({ groups: Array.from({ length: 8 }, (_, k) => ({ from: k * 10 + 1, to: (k + 1) * 10, type: 'body' })) }),
    80,
  );
  assert(g80 && g80.filter((g) => g.type === 'body').length === 8, '80 行正文分成多个自然段不应被误判坍缩');

  let thinkCalls = 0;
  customHandler = (req, res) => {
    thinkCalls += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (thinkCalls === 1) {
      res.end(JSON.stringify({
        choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '', reasoning_content: '先逐行分析每一行的类型……'.repeat(50) } }],
        usage: { completion_tokens: 2400, completion_tokens_details: { reasoning_tokens: 2400 } },
      }));
    } else {
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: okSegJson } }] }));
    }
  };
  const beforeThink = serverHits;
  const rThink = await segmentPage({ lines: cand5.map((l) => ({ ...l, text: l.text + ' thinking retry' })), columns: 1 }, cfg);
  assert(rThink.groups[0].type === 'body' && serverHits === beforeThink + 2, '思考耗尽空正文后应重试一次并成功');
  assert(bodiesSeen.at(-1).max_tokens > bodiesSeen.at(-2).max_tokens, '重试应加大 max_tokens 预算');
  assert.equal(bodiesSeen.at(-1).thinking?.type, 'disabled', '空正文重试应尝试关闭思考');

  // 7. content 为分段数组格式 + 非法 JSON 校验重试
  customHandler = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: [
      { type: 'text', text: '{"groups":[{"from":1,"to":2,' },
      { type: 'text', text: '"type":"body"}]}' },
    ] } }] }));
  };
  const arrOut = await chatComplete({
    system: 'sys', user: 'u', cfg,
    validate: (t) => Boolean(normalizeGroups(t, 5)),
  });
  assert.equal(arrOut, '{"groups":[{"from":1,"to":2,"type":"body"}]}', '数组分段 content 应拼接出完整 JSON');

  customHandler = (req, res, body) => {
    const retryCount = body.messages?.length && body.messages.at(-1).content.includes('再次强调') ? 2 : 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: retryCount === 1 ? 'Sure, let me explain the layout first...' : okSegJson } }],
    }));
  };
  const badThenOk = await chatComplete({ system: 'sys', user: 'u', cfg, validate: (t) => Boolean(normalizeGroups(t, 5)) });
  assert.equal(badThenOk, okSegJson, '首次输出非 JSON 时应带校验回调自动重试恢复');

  // 8. 严格网关依次拒绝 response_format / max_tokens / temperature -> 全部自动去参兼容并成功
  bodiesSeen.length = 0;
  customHandler = (req, res, body) => {
    const rejectParam = (name) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Unsupported parameter: ${name} is not supported with this model` } }));
    };
    if (body.response_format) return rejectParam('response_format');
    if (body.max_tokens) return rejectParam('max_tokens (use max_completion_tokens instead)');
    if ('temperature' in body) return rejectParam('temperature');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: okSegJson } }] }));
  };
  const strictOut = await chatComplete({ system: 'sys', user: 'u', cfg });
  assert.equal(strictOut, okSegJson, '严格推理网关参数被拒后应自动改参重试成功');
  assert(!bodiesSeen.at(-1).response_format && !('temperature' in bodiesSeen.at(-1)) && bodiesSeen.at(-1).max_completion_tokens >= 4096, '末次请求应去掉不支持的参数');

  // 9. 持续空响应：有限次数内停止并抛出带 finish_reason 诊断的错误（不再是干巴巴的 (空响应)）
  bodiesSeen.length = 0;
  customHandler = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'thinking...' } }],
      usage: { completion_tokens_details: { reasoning_tokens: 8192 } },
    }));
  };
  let threw = null;
  try {
    await chatComplete({ system: 'sys', user: 'u', cfg, maxTokens: 2400, validate: (t) => Boolean(normalizeGroups(t, 5)) });
  } catch (e) {
    threw = e;
  }
  assert(threw && threw.code === 'empty_or_bad_completion', `持续空响应应抛 empty_or_bad_completion，实际：${threw?.message}`);
  assert(threw.message.includes('finish_reason=length') && !threw.message.includes('(空响应)'), '错误信息应包含具体诊断而非 (空响应)');
  assert(bodiesSeen.length >= 3 && bodiesSeen.length <= 8, `持续失败请求次数必须有界（3..8），实际 ${bodiesSeen.length}`);
  customHandler = null;

  // 10. 显式关闭思考开关：首轮即带关闭思考参数；被网关 400 拒绝后去参且不再反复加回
  bodiesSeen.length = 0;
  let seg10Calls = 0;
  customHandler = (req, res, body) => {
    seg10Calls += 1;
    if (seg10Calls === 1 && body.thinking) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Extra inputs are not permitted: thinking, enable_thinking, chat_template_kwargs' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: seg10Calls === 2 ? '非 JSON 试探' : okSegJson } }] }));
  };
  const explicitOff = await chatComplete({
    system: 'sys', user: 'u', cfg: { ...cfg, disableThinking: true },
    validate: (t) => Boolean(normalizeGroups(t, 5)),
  });
  assert.equal(explicitOff, okSegJson, '显式关闭思考后经参数拒绝与非 JSON 重试仍应成功');
  assert.equal(bodiesSeen[0].thinking?.type, 'disabled', '开启关闭思考后第一次请求就应带 thinking=disabled');
  assert.equal(bodiesSeen[0].enable_thinking, false, '第一次请求就应带 enable_thinking=false');
  assert(!bodiesSeen.at(-1).thinking && !('enable_thinking' in bodiesSeen.at(-1)), '思考参数被 400 拒绝后不应在后续重试反复加回');

  // 11. Gemini 关闭思考：generationConfig 带 thinkingBudget:0，且最终返回不含 thought 思考片段
  let gemBody = null;
  customHandler = (req, res, body) => {
    gemBody = body;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: '内部推理草稿' }, { text: okSegJson }] } }],
    }));
  };
  const gemOut = await chatComplete({
    system: 'sys', user: 'u',
    cfg: { provider: 'gemini', baseUrl: `${origin}/v1beta`, model: 'gemini-test', apiKey: 'k', disableThinking: true },
    validate: (t) => Boolean(normalizeGroups(t, 5)),
  });
  assert.equal(gemOut, okSegJson, 'Gemini 返回应只取非 thought 正文片段');
  assert.equal(gemBody.generationConfig.thinkingConfig?.thinkingBudget, 0, 'Gemini 开启关闭思考应发 thinkingBudget:0');
  customHandler = null;

  console.log('AI segment tests ok (11 groups)');
} finally {
  await new Promise((r) => server.close(r));
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* SQLite 句柄释放延迟时交给系统清理 */
  }
}
