/**
 * 生成样式一致性校验：styles.raw.css 生成的两个文件必须与源文件同步。
 * 修改 raw 后忘记执行 npm run css:scope 会在这里被拦截。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from './scope-css.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const expected = generate();
const targets = [
  ['public/translate/styles.css', expected.view],
  ['public/sidebar.css', expected.side],
];

let failed = 0;
for (const [relative, want] of targets) {
  const file = path.join(root, relative);
  const actual = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (actual !== want) {
    failed += 1;
    console.error(`✗ ${relative} 与 styles.raw.css 不一致，请执行 npm run css:scope`);
  } else {
    console.log(`✓ ${relative} 已同步`);
  }
}

if (failed) process.exit(1);
