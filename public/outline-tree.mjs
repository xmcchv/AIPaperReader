/**
 * 章节层级树：从块列表的 heading 文本解析编号与级别，生成章节路径元数据。
 * 纯函数、零依赖；供译文块、追问上下文和原文栏共用，保证章节路径一致。
 */

const ROMAN = /^(?:[IVXLC]+)\./i;
const NAMED = /^(?:abstract|keywords|index\s+terms|introduction|related\s+work|background|preliminar|method|approach|experiment|evaluation|result|discussion|conclusion|acknowledg|reference|bibliography|appendix)/i;

/** 解析章节编号 → { level, number, title }；非标题返回 null */
export function parseHeading(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s || s.length > 160) return null;
  const num = s.match(/^(\d+(?:\.\d+)*)\.?\s+(.+)$/);
  if (num) {
    const parts = num[1].split('.').map(Number);
    return { level: Math.min(parts.length, 6), number: num[1], title: num[2].trim() };
  }
  const roman = s.match(/^([IVXLC]+)\.\s+(.+)$/i);
  if (roman) return { level: 1, number: roman[1].toUpperCase(), title: roman[2].trim() };
  const app = s.match(/^(appendix)\s+([A-Z])(?:\.\s+|\s+[-–:]\s+)?(.+)?$/i);
  if (app) return { level: 1, number: `Appendix ${app[2].toUpperCase()}`, title: (app[3] || '').trim() || `Appendix ${app[2].toUpperCase()}` };
  if (ROMAN.test(s) || NAMED.test(s)) {
    const title = s.replace(/^[IVXLC]+\.\s*/i, '').trim();
    if (title.length <= 100) return { level: 1, number: '', title };
  }
  return null;
}

/**
 * 构建章节树并给每个块附加 section 路径。
 * @param {Array} blocks 形如 { text, kind, page, ... }
 * @returns {{ sections: Array, byBlock: Array<string> }}
 */
export function annotateSections(blocks) {
  const sections = [];
  const stack = [];
  const byBlock = [];
  let ordinal = 0;
  for (const b of blocks || []) {
    const isHeading = b.kind === 'heading' || (b.kind !== 'table' && parseHeading(b.text));
    const parsed = isHeading ? parseHeading(b.text) : null;
    if (parsed) {
      while (stack.length && stack[stack.length - 1].level >= parsed.level) stack.pop();
      const id = `s${++ordinal}`;
      const section = {
        id,
        level: parsed.level,
        number: parsed.number,
        title: parsed.title,
        path: [...stack.map((s) => (s.number ? `${s.number} ${s.title}` : s.title)), parsed.number ? `${parsed.number} ${parsed.title}` : parsed.title].join(' / '),
        page: b.page ?? 0,
        parent: stack.length ? stack[stack.length - 1].id : null,
      };
      sections.push(section);
      stack.push(section);
      byBlock.push(section.path);
    } else {
      byBlock.push(stack.length ? stack[stack.length - 1].path : '');
    }
  }
  return { sections, byBlock };
}

/** 仅返回层级树（不含块注释） */
export function buildSectionTree(blocks) {
  return annotateSections(blocks).sections;
}
