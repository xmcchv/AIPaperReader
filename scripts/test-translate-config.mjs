/**
 * D2 回归测试：翻译引擎凭据从「明文 prefs」迁到「config.json 密文」。
 *
 *   node scripts/test-translate-config.mjs
 *
 * 全程用临时 HOME，不碰真实配置；不访问外部网络。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 5400 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-d2-'));
const configPath = path.join(home, 'config.json');
const env = {
  ...process.env,
  PORT: String(PORT),
  HOST: '127.0.0.1',
  PAPERLENS_HOME: home,
  PAPERLENS_CONFIG: configPath,
  PAPERLENS_DATA_DIR: path.join(home, 'data'),
  // 图谱配置的只读回退指向真实用户目录，测试时必须隔离掉
  KGRAPH_CONFIG: path.join(home, 'kgraph.json'),
  PAPERLENS_PASSPHRASE: '',
  KGRAPH_PASSPHRASE: '',
};

const PASS = 'test-pass-123';
const KEY = 'sk-test-0123456789';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let child = null;

async function start() {
  child = spawn(process.execPath, ['server/index.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (c) => (logs += c));
  child.stderr.on('data', (c) => (logs += c));
  for (let i = 0; i < 100; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {
      /* 等待启动 */
    }
    await sleep(120);
  }
  throw new Error(`服务没有启动：\n${logs}`);
}

async function stop() {
  if (!child) return;
  child.kill();
  await sleep(400);
  child = null;
}

const json = async (p, init) => {
  const r = await fetch(BASE + p, init);
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
};

const post = (p, body) =>
  json(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

try {
  await start();

  // 1. 初始：没有翻译配置
  let cfg = (await json('/api/translate/config')).body;
  assert(cfg.provider === 'free', `初始 provider 应为 free，实际 ${cfg.provider}`);
  assert(Object.keys(cfg.providers || {}).length === 0, '初始不应有服务商配置');

  // 2. 带主密码保存 Key（预先放入无 apiKey 的旧版免费引擎偏好残留，模拟真实老用户升级）
  await json('/api/store/prefs', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prefs: { cfg: { provider: 'free', baseUrl: '', model: '' } } }),
  });
  const saved = await post('/api/translate/config', {
    provider: 'deepseek',
    config: { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: KEY },
    passphrase: PASS,
  });
  assert(saved.status === 200, `保存失败：${JSON.stringify(saved.body)}`);
  cfg = (await json('/api/translate/config')).body;
  assert(cfg.provider === 'deepseek', `保存大模型后当前引擎应为 deepseek，实际回退成了 ${cfg.provider}`);
  const prefsAfterSave = (await json('/api/store/prefs')).body.prefs || {};
  assert(!prefsAfterSave.cfg, '保存大模型后应清掉旧的 prefs.cfg（含残留的 provider:free）');

  // 即使外部旧页面又往 prefs 写入了 cfg.provider='free'，磁盘已保存的 config.json provider 也不能被盖掉
  await json('/api/store/prefs', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prefs: { cfg: { provider: 'free' } } }),
  });
  cfg = (await json('/api/translate/config')).body;
  assert(cfg.provider === 'deepseek', 'config.json 已保存 provider 时，不得被 prefs.cfg 里的 free 覆盖');

  const raw = fs.readFileSync(configPath, 'utf8');
  assert(raw.includes('api_key_enc'), 'config.json 里没有密文');
  assert(!raw.includes(KEY), 'config.json 里出现了明文 Key');

  // 3. 接口不回传 Key
  cfg = (await json('/api/translate/config')).body;
  assert(cfg.providers.deepseek?.has_key === true, 'has_key 应为 true');
  assert(!JSON.stringify(cfg).includes(KEY), '接口把 Key 回传了');

  // 4. 空 Key + 主密码：不覆盖已有密文
  const keep = await post('/api/translate/config', {
    provider: 'deepseek',
    config: { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: '' },
    passphrase: PASS,
  });
  assert(keep.status === 200, `再保存失败：${JSON.stringify(keep.body)}`);
  assert(fs.readFileSync(configPath, 'utf8').includes('api_key_enc'), '空 Key 把密文清掉了');

  // 4b. 只传 provider 的部分保存：未提供的 baseUrl / model / apiKey 保持原值不被空串抹掉
  const partial = await post('/api/translate/config', {
    provider: 'deepseek',
    config: { provider: 'deepseek' },
  });
  assert(partial.status === 200, `部分字段保存失败：${JSON.stringify(partial.body)}`);
  cfg = (await json('/api/translate/config')).body;
  assert(cfg.providers.deepseek?.base_url === 'https://api.deepseek.com/v1', '未传 baseUrl 不应清空已保存地址');
  assert(cfg.providers.deepseek?.model === 'deepseek-chat', '未传 model 不应清空已保存模型');
  assert(cfg.providers.deepseek?.has_key === true, '未传 apiKey 不应清掉已解锁 Key');

  // 4c. 单独保存关闭思考开关（部分字段更新）：不清空地址/模型/Key，重启后仍保持
  assert(cfg.disableThinking === true, '未显式设置时关闭思考默认开启');
  const toggleThink = await post('/api/translate/config', {
    provider: 'deepseek',
    config: { provider: 'deepseek', disableThinking: false },
  });
  assert(toggleThink.status === 200, `保存关闭思考开关失败：${JSON.stringify(toggleThink.body)}`);
  cfg = (await json('/api/translate/config')).body;
  assert(cfg.disableThinking === false && cfg.providers.deepseek?.disable_thinking === false, 'disableThinking=false 应立即在配置接口反映');
  assert(cfg.providers.deepseek?.base_url === 'https://api.deepseek.com/v1' && cfg.providers.deepseek?.has_key === true, '只改开关不应清空地址或 Key');

  // 5. 重启后是锁定态：batch/test/segment 应在调用上游前返回 423，且不发起外部请求
  await stop();
  await start();
  cfg = (await json('/api/translate/config')).body;
  assert(cfg.disableThinking === false, '重启后 disableThinking=false 应保持');
  assert(cfg.locked === true, '重启后应为锁定态');
  assert(cfg.provider === 'deepseek', `重启后引擎仍应保持 deepseek，实际 ${cfg.provider}`);
  assert(cfg.providers.deepseek?.has_key === false, '锁定态不应报告 has_key');
  assert(cfg.providers.deepseek?.locked === true, 'GET config 应报告 providers.deepseek.locked=true');
  const cipherBefore = JSON.parse(fs.readFileSync(configPath, 'utf8')).translate.providers.deepseek.api_key_enc;
  assert(cipherBefore, '重启后密文应仍在磁盘上');

  // 传入 127.0.0.1:9 的不可达 baseUrl：若 423 未提前拦截，会直接本地连接拒绝而非打到外部
  const lockedProbe = { provider: 'deepseek', baseUrl: 'http://127.0.0.1:9/v1', model: 'deepseek-chat', apiKey: '' };
  const batchLocked = await post('/api/translate/batch', { texts: ['Hello world'], config: lockedProbe });
  assert(batchLocked.status === 423, `锁定态翻译应返回 423，实际 ${batchLocked.status}`);
  assert(batchLocked.body.error === 'translate_key_locked', `423 业务码不符：${JSON.stringify(batchLocked.body)}`);
  const testLocked = await post('/api/translate/test', { config: lockedProbe });
  assert(testLocked.status === 423 && testLocked.body.error === 'translate_key_locked', '测试连接在锁定态也应返回 423');
  const segLocked = await post('/api/translate/segment', {
    lines: [{ text: 'Hello world', size: 10 }],
    config: lockedProbe,
  });
  assert(segLocked.status === 423 && segLocked.body.error === 'translate_key_locked', 'AI 分段在锁定态也应返回 423');

  // 5b. Key 留空 + 正确主密码走保存接口：直接解锁且不改动密文
  const unlockViaSave = await post('/api/translate/config', {
    provider: 'deepseek',
    config: { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: '' },
    passphrase: PASS,
  });
  assert(unlockViaSave.status === 200 && unlockViaSave.body.ok, `留空 Key 解锁失败：${JSON.stringify(unlockViaSave.body)}`);
  cfg = (await json('/api/translate/config')).body;
  assert(cfg.providers.deepseek?.has_key === true && cfg.providers.deepseek?.locked === false, '留空 Key + 主密码保存后应已解锁');
  const cipherAfterSaveUnlock = JSON.parse(fs.readFileSync(configPath, 'utf8')).translate.providers.deepseek.api_key_enc;
  assert(JSON.stringify(cipherAfterSaveUnlock) === JSON.stringify(cipherBefore), '只输主密码解锁不应改动磁盘密文');

  // 5c. 再重启回锁定态：Key 留空 + 错误主密码返回 400，密文不变且仍未解锁
  await stop();
  await start();
  const wrongPass = await post('/api/translate/config', {
    provider: 'deepseek',
    config: { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: '' },
    passphrase: 'wrong-pass-999',
  });
  assert(wrongPass.status === 400 && wrongPass.body.ok === false, `错误主密码应返回 400，实际 ${wrongPass.status}`);
  const cipherAfterWrong = JSON.parse(fs.readFileSync(configPath, 'utf8')).translate.providers.deepseek.api_key_enc;
  assert(JSON.stringify(cipherAfterWrong) === JSON.stringify(cipherBefore), '错误主密码不应改动磁盘密文');
  cfg = (await json('/api/translate/config')).body;
  assert(cfg.providers.deepseek?.has_key === false && cfg.locked === true, '错误主密码后仍应保持锁定态');

  // 5d. 正常解锁恢复，供后续用例继续使用
  const unlocked = await post('/api/config/unlock', { passphrase: PASS });
  assert(unlocked.status === 200 && unlocked.body.ok, `解锁失败：${JSON.stringify(unlocked.body)}`);
  cfg = (await json('/api/translate/config')).body;
  assert(cfg.providers.deepseek?.has_key === true, '解锁后 has_key 应恢复');
  assert(cfg.locked === false, '解锁后不应还是锁定态');

  // 6. 旧版明文 prefs → 输入主密码保存一次即完成加密迁移
  await json('/api/store/prefs', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prefs: {
        cfg: { provider: 'deepl', baseUrl: 'https://api-free.deepl.com', model: 'ZH', apiKey: 'deepl-legacy-key' },
        theme: 'dark',
      },
    }),
  });
  const migrate = await post('/api/translate/config', {
    provider: 'deepl',
    config: { provider: 'deepl', baseUrl: 'https://api-free.deepl.com', model: 'ZH', apiKey: '' },
    passphrase: PASS,
  });
  assert(migrate.status === 200, `迁移旧 Key 失败：${JSON.stringify(migrate.body)}`);
  const raw2 = fs.readFileSync(configPath, 'utf8');
  assert(raw2.includes('deepl'), 'config.json 里没有 deepl 配置');
  assert(!raw2.includes('deepl-legacy-key'), '旧 Key 还是明文');

  const prefs = (await json('/api/store/prefs')).body.prefs || {};
  assert(!prefs.cfg, 'prefs 里的明文 cfg 没被清掉');
  assert(prefs.theme === 'dark', '迁移时误删了其它偏好');

  // 7. AI 批量翻译输出解析容错（纯函数；动态 import 前隔离进程内数据目录环境变量）
  process.env.PAPERLENS_HOME = home;
  process.env.PAPERLENS_CONFIG = configPath;
  process.env.PAPERLENS_DATA_DIR = path.join(home, 'data');
  process.env.KGRAPH_CONFIG = path.join(home, 'kgraph.json');
  const { parseTranslations } = await import('../server/translate/translate.mjs');

  const eqArr = (got, want, label) =>
    assert(JSON.stringify(got) === JSON.stringify(want), `${label}：期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}`);

  eqArr(parseTranslations('["第一段","第二段"]', 2), ['第一段', '第二段'], '标准 JSON 数组');
  eqArr(parseTranslations('{"translations":["甲","乙"]}', 2), ['甲', '乙'], 'translations 包装对象');
  eqArr(parseTranslations('```json\n[{"zh":"你好"},{"translation":"世界"}]\n```', 2), ['你好', '世界'], '对象元素 + 代码围栏');
  // 模型在字符串内直接输出裸换行，并带尾逗号
  const rawNewline = '这是第一行\n第二句还没翻完。';
  const messyJson = '{"translations": [\n"' + rawNewline + '",\n"第二段译文",\n],}';
  eqArr(parseTranslations(messyJson, 2), ['这是第一行\n第二句还没翻完。', '第二段译文'], '裸换行 + 尾逗号容错');
  eqArr(
    parseTranslations('以下是译文：\n<<<SEG 1>>>\n第一段译文\n<<<SEG 2>>>\n第二段译文\n', 2),
    ['第一段译文', '第二段译文'],
    '<<<SEG 1>>> 协议带前言',
  );
  eqArr(
    parseTranslations('```\n<<<SEG 0>>> 零号\n<<<SEG 1>>> 一号\n```', 2),
    ['零号', '一号'],
    '<<<SEG 0>>> 零基编号 + 围栏',
  );
  eqArr(parseTranslations('1. 第一条译文\n2. 第二条译文', 2), ['第一条译文', '第二条译文'], '编号行兜底去掉首条序号');
  eqArr(parseTranslations('["第一句上半截","第一句下半截"]', 1), ['第一句上半截\n第一句下半截'], 'n=1 多数组项拼接');
  assert(parseTranslations('完全不是格式的回答', 3) === null, '无法解析时返回 null');

  console.log('D2 ok：加密存储 / 不回传 / 423 锁定拦截与留空密码解锁 / 旧明文迁移 / AI 输出容错解析');
} finally {
  await stop();
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
  } catch {
    /* 临时目录交给系统清理 */
  }
}
