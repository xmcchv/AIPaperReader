/**
 * 回归测试：精读正文截断策略。
 *
 * 背景：旧版 trimPaper 按固定字符数取「头 70% + 尾 30%」，正文中段被整段删除。
 * 方法章节通常在中段，于是模型只看到 Nomenclature 与结论，产出
 * "给定正文的方法细节在 Nomenclature 后被省略"。本测试锁住这个回归点。
 */
import assert from 'node:assert/strict';
import { trimPaper, readingMessages, structureMessages } from '../server/prompts.mjs';

const LINE = 'Background sentence about robotics and exploration. ';
const METHOD_MARK = 'LOCAL_TERRAIN_ANALYSIS';
const block = (label, repeat) => `${label}\n${LINE.repeat(repeat)}\n`;
const method = Array.from({ length: 10 }, (_, i) =>
  `Step ${i + 1}: ${METHOD_MARK} builds a local terrain map and updates the topology incrementally. `
  + 'dense description of the proposed method with parameters and formulas. '.repeat(9),
).join('\n');

// 方法段位于全文约 63%~78% 处——旧策略必丢，新策略必须保留。
const longPaper = [
  block('Abstract', 400),
  block('Nomenclature', 60),
  block('Introduction', 150),
  block('Related Work', 100),
  method,
  block('Experiments', 150),
  block('Conclusion', 100),
].join('\n');

// 1) 短文本原样（仅做换行归一化与去空白）
assert.equal(trimPaper('  Abstract\r\nShort paper.  '), 'Abstract\nShort paper.');

// 2) 长文本走等距节选，标记可见、长度受控、旧提示语消失
assert.ok(longPaper.length > 48000, `fixture too short: ${longPaper.length}`);
const trimmed = trimPaper(longPaper);
assert.ok(trimmed.includes('等距节选'), '应带等距节选标记');
assert.ok(trimmed.includes(METHOD_MARK), '方法中段必须保留（核心回归点）');
assert.ok(trimmed.length <= 48200, `节选后长度失控: ${trimmed.length}`);
assert.ok(!trimmed.includes('中间内容因长度限制省略'), '旧的"砍中间"提示语不应再出现');

// 3) 对照：旧「头 70% + 尾 30%」确实会丢掉方法，证明这是曾经的 bug
const oldHead = longPaper.slice(0, Math.floor(26000 * 0.7));
const oldTail = longPaper.slice(-Math.floor(26000 * 0.3));
assert.ok(!(oldHead + oldTail).includes(METHOD_MARK), '对照失败：旧策略不该保留方法中段');

// 4) 自定义小上限仍然覆盖中段的采样点
const small = trimPaper(longPaper, 6000);
assert.ok(small.length <= 6200, `自定义上限失效: ${small.length}`);
assert.ok(small.includes(METHOD_MARK), '小上限下方法仍应被等距采样命中');

// 5) 提示词带上方法与防误判约束
const reading = readingMessages(longPaper, { title: 'RAEM' });
assert.ok(reading[0].content.includes('不要'), 'system 应约束模型不要误判为正文被截断');
assert.ok(reading[1].content.includes(METHOD_MARK), '精读提示词应携带方法细节');
const structure = structureMessages(longPaper, '已有精读笔记', { title: 'RAEM', sections: [] });
assert.ok(structure[1].content.includes(METHOD_MARK), '结构化提示词应携带方法细节');

console.log('✓ trim-paper: 短文本原样 / 长文本等距节选保留方法中段 / 长度受控 / 提示词防误判');
