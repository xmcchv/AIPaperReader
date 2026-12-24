/**
 * 回归测试：精读正文边界与长度策略。
 *
 * 历史回归点：
 *  1) 旧版「头 70% + 尾 30%」把正文中段（方法章节）整段删掉，模型误判"方法细节被省略"；
 *  2) 等距采样会在长论文中丢失大量连续正文。
 *
 * 当前契约：先裁到结论结束（剔除参考文献与附录），再连续全文送入模型；
 * 只有显式选择等距节选或超出长度上限时才标注/裁剪。
 */
import assert from 'node:assert/strict';
import {
  DEFAULT_PROMPTS,
  cutToConclusion,
  preparePaperBody,
  trimPaper,
  readingMessages,
  structureMessages,
  summaryMessages,
  setPrompts,
} from '../server/prompts.mjs';

const LINE = 'Background sentence about robotics and exploration. ';
const METHOD_MARK = 'LOCAL_TERRAIN_ANALYSIS';
const block = (label, repeat) => `${label}\n${LINE.repeat(repeat)}\n`;
const method = Array.from({ length: 10 }, (_, i) =>
  `Step ${i + 1}: ${METHOD_MARK} builds a local terrain map and updates the topology incrementally. `
  + 'dense description of the proposed method with parameters and formulas. '.repeat(9),
).join('\n');

// 方法段位于全文约 63%~78% 处——旧「头尾拼接」必丢，连续全文必须保留。
const longPaper = [
  block('Abstract', 400),
  block('Nomenclature', 60),
  block('Introduction', 150),
  block('Related Work', 100),
  method,
  block('Experiments', 150),
  '5. Conclusion',
  block('本文提出的框架在多个场景下验证了有效性', 100),
  'References',
  '[1] Author A, et al. A paper. 2020.',
  '[2] Author B, et al. Another paper. 2021.',
  '[3] Author C, et al. Third paper. 2022.',
  'Appendix A',
  '附录中的补充推导与额外实验表格。',
].join('\n');

setPrompts({});

// 1) 短文本原样（仅做换行归一化与去空白）
assert.equal(trimPaper('  Abstract\r\nShort paper.  '), 'Abstract\nShort paper.');

// 2) 结论边界：保留结论全节，剔除其后的参考文献与附录
const cut = cutToConclusion(longPaper);
assert.ok(cut.length < longPaper.length, '应裁掉参考文献与附录');
assert.ok(cut.includes('5. Conclusion'), '应保留结论标题');
assert.ok(cut.includes('本文提出的框架在多个场景下验证了有效性'), '应保留结论正文');
assert.ok(!cut.includes('References') && !cut.includes('[1] Author A'), '应剔除参考文献');
assert.ok(!cut.includes('Appendix A') && !cut.includes('附录中的补充推导'), '应剔除附录');

// 3) 找不到结论标题但有 References / Appendix 时，裁到第一个尾部标题前
const noConclusion = '正文内容。\nReferences\n[1] Author 2020.\nAppendix\n附录内容';
assert.equal(cutToConclusion(noConclusion).trim(), '正文内容。');

// 4) 无标题参考文献块：结论后连续 3 条参考文献格式即停止
const untitledRefs = [
  block('正文主体', 20), 'VI. Conclusions', '结论要点如下。',
  '[1] A. Smith, 2020.', '[2] B. Jones, 2021.', '[3] C. Lee, 2022.',
].join('\n');
const untitledCut = cutToConclusion(untitledRefs);
assert.ok(untitledCut.includes('结论要点如下'), '无标题参考块前应保留结论');
assert.ok(!untitledCut.includes('[1] A. Smith'), '应识别连续参考文献条目');

// 5) 正文句中的 "In conclusion, ..." 不应被误判为结论标题
const inlineConclusion = '引言。\nIn conclusion, we find X. 更多正文。\nReferences\n[1] A';
assert.ok(cutToConclusion(inlineConclusion).includes('更多正文。'), '不应把句中结论误判为标题');

// 6) 默认连续全文：边界内一字不漏、无等距节选标记、无尾部超限标记
assert.equal(DEFAULT_PROMPTS.trim_limit, 160000);
assert.equal(DEFAULT_PROMPTS.paper_scope, 'through_conclusion');
assert.equal(DEFAULT_PROMPTS.overflow_mode, 'continuous');
const prep = preparePaperBody(longPaper);
assert.equal(prep.truncated, false, '默认上限下不应截断');
assert.equal(prep.text, cut, '送入模型的正文应等于裁到结论的连续全文');
assert.ok(prep.text.includes(METHOD_MARK), '方法中段必须完整保留');
assert.ok(!prep.text.includes('等距节选') && !prep.text.includes('超出本次输入上限'));

// 7) 显式切到全文范围时，参考文献与附录保留
const all = preparePaperBody(longPaper, { scope: 'all' });
assert.equal(all.text, longPaper);
assert.ok(all.text.includes('Appendix A'));

// 8) 超限策略：连续模式明确标注尾部未送入；等距采样模式仍覆盖方法中段
const smallCont = preparePaperBody(longPaper, { limit: 6000, mode: 'continuous' });
assert.ok(smallCont.truncated && smallCont.text.length <= 6000);
assert.ok(smallCont.text.includes('超出本次输入上限'), '连续模式超限应显式提示');
assert.ok(!smallCont.text.includes('等距节选'));
const smallSample = trimPaper(longPaper, 6000, 'sample');
assert.ok(smallSample.length <= 6200, `自定义上限失效: ${smallSample.length}`);
assert.ok(smallSample.includes('等距节选') && smallSample.includes(METHOD_MARK));

// 9) 提示词链路：精读/结构化均携带连续正文且不含附录；摘要核对仍用等距采样
const reading = readingMessages(longPaper, { title: 'RAEM' });
assert.ok(reading[0].content.includes('不要'), 'system 应约束模型不要误判为正文被截断');
assert.ok(reading[1].content.includes(METHOD_MARK), '精读提示词应携带方法细节');
assert.ok(!reading[1].content.includes('Appendix A'), '精读提示词不应携带附录');
assert.ok(!reading[1].content.includes('等距节选'), '精读提示词不应出现节选标记');
const structure = structureMessages(longPaper, '已有精读笔记', { title: 'RAEM', sections: [] });
assert.ok(structure[1].content.includes(METHOD_MARK), '结构化提示词应携带方法细节');
assert.ok(!structure[1].content.includes('Appendix A'), '结构化提示词不应携带附录');
const summary = summaryMessages(longPaper, { title: 'RAEM' });
assert.ok(summary[1].content.includes('等距节选'), '摘要核对仍使用等距采样覆盖头中尾');

// 10) 恢复默认，避免影响同进程其他测试
setPrompts({});
console.log('✓ trim-paper: 结论边界裁剪 / 连续全文 / 超限显式提示 / 可选等距节选 / 提示词防误判');
