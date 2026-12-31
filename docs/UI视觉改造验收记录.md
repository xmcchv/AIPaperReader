# PaperLens UI 视觉改造验收记录

- 日期：2026-12-22
- 依据：[UI视觉设计基调与改造路线图](UI视觉设计基调与改造路线图.md)
- 范围：P0 一致性/可读性、P1 默认主题、P2 皮肤收敛、P3 色板与无障碍、P4 三视图收口与截图验证。
- 结论：路线图进入可验收状态；未改动后端接口、数据库或论文解析/翻译业务逻辑。

## 1. 已落地内容

| 领域 | 落地结果 |
| --- | --- |
| 设计令牌 | 补齐 28/32/36px 控件高度、4px 小圆角、10% 轻量强调底、`--app-on-accent`、细分隔线与浮层阴影；新增 `--app-control-border`，交互控件轮廓达到 3:1 非文本对比度，分隔线仍保持轻量。 |
| 默认主题 | 默认改为经典浅色。纸面、阅读区、图谱画布使用中性暖灰/白底，强调色统一为低饱和蓝紫；深色模式为石墨中性底，不使用纯黑/纯白大面积表面。 |
| 六套色板 | 保守沿用 `classic / ocean / forest / amber / rose / slate` 标识，重校浅色与深色 12 组核心色、状态色、正文/弱化文字和强调色上的前景色。PDF 页面仍为独立白色纸张，不受色板着色。 |
| 材质分层 | 默认模式表面不透明、无模糊；Windows 毛玻璃只给固定导航/面板使用不透明度较高的 Mica，仅临时对话框使用 Acrylic；液态玻璃只保留在顶栏和少量关键控件，内容区始终不透明，取消文字边缘折射效果，并提供不支持模糊时的回退。 |
| 主题预览 | 色板预览读取当前明暗模式，并显示真实背景、表面、文字、强调色；三张材质皮肤预览改为从当前实际 token 取色，不再使用固定的深色/霓虹假图。 |
| 自定义颜色保护 | 自定义强调色/背景色会实时校验与当前背景、表面、文字、强调色的对比度。低于 4.5:1 时不应用，保留原值并显示原因提示；已保存的风险颜色在恢复主题时会被清理。 |
| 顶栏与响应式 | 顶栏阅读顺序统一为品牌 → 三视图切换 → 当前视图面板开关 → 操作区。统一面板开关尺寸与边界，补齐 1120/960/860/620 断点；1024、760 与等效 200% 缩放 720px 宽度下无页面横向溢出，工具条开关不再竖排换行。 |
| 三视图收口 | 翻译卡、精读正文与卡片正文继承界面字号；弱化重复边框，强化选中态与主按钮；清除翻译页/侧栏/知识图谱中与主题脱节的硬编码颜色；知识图谱节点、连线、标签从全局语义 token 读取，画布恢复中性表面。 |
| 键盘与动效 | 所有可交互控件补齐统一 `:focus-visible` 强调色轮廓（2px、外偏移 2px），输入框保留内环；侧栏、分段控件与选中卡片使用底部/内描边标记状态；保留减少动效媒体查询。 |

主要代码入口：

- 令牌与派生色：`public/tokens.css`
- 六套色板：`public/theme.css`
- 外观偏好、主题面板、自定义颜色校验：`public/appearance.js`
- 材质与主题面板样式：`public/appearance.css`
- 跨视图视觉精修与响应式：`public/ui.css`、`public/shell.css`
- 顶栏结构与根属性：`public/topbar.js`、`public/index.html`
- 翻译源样式：`public/translate/styles.raw.css` → 重新生成 `public/translate/styles.css`、`public/sidebar.css`
- 知识图谱：`public/kg/starfield.js`、`public/kg/styles.css`、`public/kg/styles.scoped.css`
- 视觉回归脚本：`scripts/visual-check.mjs`

## 2. 自动检查结果

验证时使用独立数据副本 `PAPERLENS_DATA_DIR=%TEMP%\paperlens-ui-audit-data`，未读写真实用户论文库。

| 命令 | 结果 |
| --- | --- |
| `npm run css:scope` | 通过，生成 195 条翻译作用域规则、37 条侧栏规则 |
| `npm run check` | 通过：`checked 63 files, 0 failed`；两份生成 CSS 与源文件同步 |
| `npm run check:visual` | 全部通过：主题状态、收缩布局、空状态遮罩、工具栏、六套配色、令牌、加载遮罩、历史切换、三视图选中态、面板开关一致性及无脚本异常等 |
| 真实浏览器无障碍探针 | 默认浅色控件边框对背景/面板/面板二背景为 3.05 / 3.30 / 3.15:1；主按钮文字 7.23:1；键盘 Tab 后设置按钮 `:focus-visible` 命中且轮廓可见 |
| 自定义颜色校验 | 浅色强强调色 `#9298ff` 被判 2.3:1 并拒绝；安全强调色 `#2a3fa8` 应用成功；浅色下深背景 `#202020` 被判 1.0:1 并拒绝，原值保留 |

对比度计算脚本对六套色板 × 浅/深两模式的正文、弱化文字、强调文字、状态文字与前景色组合进行检查，全部达到 4.5:1 以上；控件轮廓在 75% `muted` 混合下，对三档表面的最低值为 3.05:1。计算脚本为本地开发辅助，放在被忽略的 `.workbuddy/` 目录，不进入产品脚本。

视觉回归脚本的三处调整均用于适配新设计/真实测试条件：

1. 产品默认改为浅色，深色回归分支现在显式点击明暗切换，而不是依赖旧默认值。
2. 数据量不足时历史列表不可滚动；紧凑顶栏用例在无溢出时临时插入不可交互的占位高度、滚动后再截图断言，并在读数后移除。
3. “清空”按钮断言限定在可见的 `.pane-head` 内，避免命中隐藏的顺序编辑浮层中同名按钮。

## 3. 截图矩阵

全部 31 张最终截图保存在 [ui-preview-v2](ui-preview-v2/)；历史基线可对照 [ui-preview/before-translate.webp](ui-preview/before-translate.webp)、[before-paper.webp](ui-preview/before-paper.webp)、[before-kg.webp](ui-preview/before-kg.webp)。

| 组合 | 覆盖 |
| --- | --- |
| 默认皮肤 · 经典浅色/深色 | 三视图 + 统一设置主题面板，1440×900 |
| Windows 毛玻璃 · 浅色/深色 | 翻译、精读、主题面板，1440×900 |
| iOS 液态玻璃 · 浅色/深色 | 翻译、精读、知识图谱、主题面板，1440×900 |
| 窄窗口 · 浅色 | 1024×768、760×900，各覆盖三视图 |
| 等效 200% 缩放 · 浅色 | 720×450 CSS 视口，三视图；`scrollWidth` 均等于视口宽度 |

### 精选：默认浅色三视图

![翻译视图：中性表面、清晰分组工具条与译文卡片](ui-preview-v2/after-loaded-translate-light.webp)

![精读视图：PDF 保持白纸，三栏表面收敛为中性色](ui-preview-v2/after-loaded-paper-light.webp)

![知识图谱：中性画布，节点/连线/标签使用语义 token](ui-preview-v2/after-loaded-kg-light.webp)

### 统一主题面板与深色模式

![统一主题面板：实时色板与三套材质预览](ui-preview-v2/after-loaded-theme-light.webp)

![深色精读视图：石墨中性表面与高对比强调色](ui-preview-v2/after-loaded-paper-dark.webp)

其余截图命名规则：

- `after-loaded-<view>-light|dark.webp`：默认皮肤，三视图与主题弹窗（`view=theme`）
- `after-loaded-<view>-glass-light|dark.webp`：Windows 毛玻璃
- `after-loaded-<view>-liquid-light|dark.webp`：iOS 液态玻璃
- `after-loaded-<view>-light-1024|760.webp`：窄窗口
- `after-loaded-<view>-light-zoom200.webp`：等效 200% 缩放

## 4. 复核备注

- 材质差异有意克制：毛玻璃主要体现在固定外壳与临时浮层，液态玻璃主要体现在顶栏通透感与控件高光；内容区不会随皮肤改变可读性或背景不透明度。
- 窄窗口/等效缩放下顶栏可完整显示并保持单行；知识图谱仍沿用既有画布平移/缩放手势，截图用于验证外壳与布局不溢出，不新增替代交互。
- 未发现阻断性遗留问题；路线图 P0–P4 的本轮改造项均已有代码与截图对应证据。

## 5. 补充核查（2026-12-23）

针对第 4 节列出的四项证据缺口逐项复核；本轮仅核查与补记，未改动产品代码。

| 核查项 | 核查结果 | 判定 |
| --- | --- | --- |
| 圆角令牌双来源 | `public/tokens.css:12/19` 同时定义 `--radius: 12px` 与 `--app-radius: 12px` 两个字面量。`public/appearance.css`（4 处 calc）、`--overlay-radius`，以及 `sidebar.css:19`、`translate/styles.raw.css:21`、`kg/styles.css:28` 等作用域桥接均消费 `--app-radius`；`ui.css` 主体 52/33/11 处消费 `--radius`/`--radius-sm`/`--radius-xs`。当前值一致，无视觉不一致；但改 `--app-radius` 不会带动 `ui.css` 主体，仍是双源隐患。 | 现状一致；令牌单源化未完全收口 |
| Tooltip / Toast / 菜单与滚动条 | 无自定义 tooltip 组件，提示使用原生 `title`；菜单/设置浮层使用 `<dialog>`，不受 skin 重复玻璃化。滚动条在 `ui.css:30-49` 以 `color-mix(in srgb, var(--text) ...)` 消费语义色并含 hover 态；错误状态 `.reading-error`/`.dialog-error`/`.dialog-ok` 使用 `--danger`/`--ok` 令牌。但 Toast 存在三套并存实现：全局 `#toast`（`styles.css:1609`，居中、999px、`z-index:100`）、翻译页 `#toasts`（`translate/styles.raw.css:1079`，右下、9px、`z-index:200`，成功/失败用整块 `--ok`/`--danger` 纯色底）、知识图谱 `#kg-toast`（`kg/styles.css:1380`，居中、10px、`z-index:60`）；全项目 z-index 散布 1–300，无统一层级令牌。三套 Toast 文字对比度经六套色板 × 浅深计算最低 5.52:1（≥4.5:1），可读性达标，但风格与层级不统一，"toast 不只靠红/绿底色"未完全落实；截图矩阵未含 Toast/错误态专项截图。 | 可读性与 skin 隔离达标；跨视图 Toast 契约与层级令牌未完全闭环 |
| 阶段 0 基线交付物 | `docs/ui-preview/` 有 30 张过程/基线截图（含 `before-translate.webp`、`before-paper.webp`、`before-kg.webp`）；`docs/前端样式架构优化方案.md` 记录 CSS 分层、加载顺序与规则归属说明，7 项优化均标完成。但路线图阶段 0 要求的"规则归属图"与"控件矩形边界/间距/对齐/对比度问题清单"无独立交付物。 | 有可替代证据；独立清单缺失 |
| 变更与 PR 粒度说明 | git 历史中相关提交为 `faac9bd`（令牌分层与跨视图复用）、`1fc2e3a`（统一设置页与三套皮肤）、`01e83ab`（按路线图重做默认主题与三视图）等，提交信息简述范围；未按路线图 DoD 逐项记录"触及区域 / 浅深与 skin 组合 / 视觉前后差异 / 已跑检查 / 剩余风险"，本验收记录为汇总式。 | 汇总式记录，非逐 PR 清单 |

补充复跑记录：2026-12-23 以空数据副本复跑 `npm run check`，通过（`checked 63 files, 0 failed`；两份生成 CSS 同步）；复跑 `npm run check:visual`，22 项通过、1 项「精读页选中态独立更新」因历史列表不足 2 条论文且该断言无 `skip` 保护而失败，属测试数据前置条件问题，与视觉改造无关。

**补充结论**：本轮 P0–P4 主体改造已完成；上述四项为**非阻断的文档与一致性收口缺口**。其中"跨视图 Toast 契约与层级令牌统一"和"圆角单源化"两项代码收口已于第 6 节完成；阶段 0 独立清单与逐 PR 粒度说明仍为文档层面的历史缺口。

## 6. 一致性收口（2026-12-23）

针对第 5 节的两项代码缺口完成小范围收口，未改动业务逻辑、论文存储与服务端。

| 收口项 | 落地改动 |
| --- | --- |
| 层级令牌 | `public/tokens.css` 新增 `--z-base / --z-raised / --z-sticky / --z-overlay / --z-modal / --z-toast` 阶梯；顶栏（`shell.css`）、翻译页 `.modal` 与 `.drop-active::after`（`translate/styles.raw.css`）、三处 Toast 均改为消费令牌；独立 kg 页用同值 fallback。 |
| Toast 统一契约 | `public/ui.css` 新增统一 `.toasts` / `.toast` 契约：三视图统一底部居中、8px 圆角、`--app-panel` 不透明表面、`--app-control-border` 轮廓、`--overlay-shadow`、13px 字号、120px 最小宽度；`error`/`err`/`ok` 状态改为语义文字色 + 8% 浅底 + `!`/`✓` 符号前缀，不再用整块红/绿底色。移除 `styles.css`、`translate/styles.raw.css`、`kg/styles.scoped.css` 中的分叉实现；`kg/styles.css` 同步等价契约供独立图谱页使用。重建 `translate/styles.css` 与 `sidebar.css`（190 / 37 条规则）。 |
| 圆角单源 | `public/tokens.css` 令 `--radius: var(--app-radius)`，`--app-radius: 12px` 成为唯一字面量真源；所有作用域与材质派生引用自动跟随。 |
| 回归断言 | `scripts/visual-check.mjs` 新增 5 项断言：三视图 Toast 视觉规格统一、三处定位与层级一致、状态图标与语义色、层级令牌生效且递增、圆角单源生效；并为「精读页选中态独立更新」补齐 `skip` 保护，与第 7 项用例保持一致。 |

验证结果：

- `npm run css:scope`、`npm run check` 通过（`checked 63 files, 0 failed`，两份生成 CSS 同步）。
- `npm run check:visual` 全部 28 项通过（含空数据副本；此前空数据下唯一失败项已由 `skip` 保护修复）。
- 六套色板 × 浅深计算 Toast 状态文字在其 8% 混合背景上的最低对比度 **4.95:1**（≥4.5:1，WCAG AA）；三处 Toast 在三种 skin 下均为不透明表面，无嵌套玻璃。
- 视觉断言覆盖合并主页面；独立 `public/kg/index.html` 的等价 Toast 契约由同规格源码保持一致，未单独跑浏览器断言。

## 7. 顶栏品牌与三视图切换器一致性（2026-12-23）

| 项目 | 根因与改动 |
| --- | --- |
| 品牌文字颜色 | `#view-paper` 未定义 `--ink`，`shell.css` 原 `.app-topbar-title strong { color: var(--ink) }` 在精读页失效并继承品牌强调色，而翻译页因作用域定义 `--ink` 呈正文色。现统一为 `color: var(--accent)`，翻译页与精读页品牌标题颜色一致。 |
| 品牌图标 | `topbar.js` 精读页原为字符 `◈`（15×18），改为 `READ_ICON` SVG（22×22、`viewBox="0 0 24 24"`、`stroke="currentColor" stroke-width="1.8"`），与翻译页 `DOC_ICON` 同规格；`shell.css` 为 `.app-topbar-brand > svg` 固定 22×22，保持 1:1 长宽比例。 |
| 三视图 `app-switch` 与选中态 | `translate/styles.raw.css` 的 `button, input, select { font: inherit; color: inherit; }` 生成 `#view-translate button` 后特异性高于 `.app-switch button`，导致翻译页切换器字号 14px、选中文字不变色。现改为 `button:not(.app-switch button)` 并重建生成 CSS；`ui.css` 为按钮统一 `height: var(--control-sm, 28px)`、`line-height: 1` 与 inline-flex 居中，消除图谱页行高导致的高度差。 |

验证：`npm run check` 通过；`npm run check:visual` 32 项全部通过（新增 4 项顶栏一致性断言）。实测三视图 `.app-switch` 均为 184×36、按钮 49/49/74×28、选中按钮文字统一为 `--accent`；同步重新打包 `release/PaperLens 2.2.6.exe`（108 MB）。

## 8. 2.2.7 收尾：公式渲染、引用角标与追问区（2026-12-23）

| 项目 | 改动 |
| --- | --- |
| 公式渲染容错 | `public/text.js` 新增 `normalizeMathLines`（合并被软换行切断的行内公式）并在 `inlineMd` 中用 `splitMath` 占位保护公式，避免 `< > &` 与 `*` 被转义破坏；`public/math.js` 新增 `repairMissingOpenDollar`、`renderMixedProse`、还原 `\$...\$`，宽松降级遇 `katex-error` 时继续尝试修复。 |
| 联网引用角标 | `markAskCitations` 把服务商联网工具返回的 `[网络][3+L16-L19]` 归并成单个 `[网络]` 角标，原始「第 n 条检索结果第 x–y 行」保留在悬停提示中。 |
| 追问区对齐 | `public/styles.css` 给 `.ask-form` 加 `align-items: center`（发送按钮与输入框垂直居中），给 `.ask-head` 加 `padding-top: 0`。 |
| 液态玻璃防抖 | `public/appearance.js` 的 `initLiquidScroll` 增加 `data-bar` 状态去重、切换后 160ms 抑制派生滚动与带回差阈值（>32px 收缩 / <8px 展开），切断顶栏高度变化引起的滚动状态来回翻转。 |

验证：`npm run check` 通过；`npm run check:visual` **38 项全部通过**（新增公式容错、联网引用归并、追问区居中与头部内边距、液态玻璃收缩栏无来回翻转共 6 项断言）。版本推进至 2.2.7，产物 `release/PaperLens 2.2.7.exe`。

## 9. 提示词自定义配置（2026-12-23）

| 项目 | 改动 |
| --- | --- |
| 提示词集中可配置 | `server/prompts.mjs` 导出 `DEFAULT_PROMPTS`、`PROMPT_FIELDS`、`normalizePrompts`、`setPrompts` / `getPrompts`；精读、结构化抽取、目录整理、追问、报告摘要的全部 System/User 提示词与三个正文长度上限均支持 `{{占位符}}` 模板与运行时覆盖。默认输出与改造前逐字一致。 |
| 持久化与恢复默认 | `server/shared/config.mjs` 在 `~/.paperlens/config.json` 中仅保存与默认不同的 `prompts` 字段；`GET /api/config` 下发字段元信息与当前生效提示词；`POST /api/config` 支持 `prompts` 部分覆盖与 `reset_prompts: true` 一键恢复默认（同时同步运行时 `setPrompts`）。 |
| 设置页界面 | 统一设置页「精读 AI 配置」标签新增折叠区「提示词自定义」，含 14 项编辑框、占位符提示与「恢复默认」按钮；`public/ui.css` 补充滚动表单样式，消费既有语义令牌。 |
| 测试隔离 | `scripts/visual-check.mjs` 为测试服务指定独立 `PAPERLENS_CONFIG`，避免回归断言写入用户真实配置；新增「提示词自定义与恢复默认可用」断言。 |

验证：`npm run check` 通过；`npm run check:visual` **39 项全部通过**。设置页截图抽查布局正常。

## 10. 精读正文范围与连续全文输入（2026-12-23）

| 项目 | 改动 |
| --- | --- |
| 结论边界裁剪 | `server/prompts.mjs` 新增 `cutToConclusion(text)`：识别中英文结论标题（含节号/罗马数字/markdown 前缀，出现在全文 30% 之后），裁到其后的 `References / Bibliography / 参考文献 / Appendix / 附录 / Supplementary / Acknowledgments / 致谢` 标题之前；无标题参考段以连续 3 条参考文献格式兜底；找不到结论但有尾部标题时裁到第一个尾部标题前；两者皆无则保留全文。仅作用于送模型文本，不改 `paper.text` 与 PDF 原文，段落锚点与追问定位不受影响。 |
| 连续全文策略 | `preparePaperBody()` / `applyLimit()` 取代等距 8 段采样为默认策略：边界内连续完整输入，无节选标记；默认上限 `trim_limit` 与 `structure_trim_limit` 由 48000 / 40000 提高到 160000，`summary_trim_limit` 保持 6000 且继续等距采样用于事实核对。超限时连续保留开头至上限并在尾部显式标注，同时 `server/index.mjs` 通过 SSE `notice` 提示用户调大上限或切换长上下文模型；可选 `overflow_mode: 'sample'` 恢复旧等距节选行为。 |
| 设置页暴露 | `PROMPT_FIELDS` 新增两项 `select` 配置：`paper_scope`（至结论 / 全文，默认前者）与 `overflow_mode`（连续全文 / 等距节选，默认前者）；`public/app.js` 支持下拉框渲染与收集，`public/styles.css` / `ui.css` 补充 select 样式；「恢复默认」同步重置。`public/app.js` 的 `renderPromptFields` 允许空字段列表后重建，避免配置尚未到达时打开设置页导致字段空白。 |
| 回归测试 | `scripts/test-trim-paper.mjs` 重写为结论边界、连续全文、超限提示、可选等距节选与提示词防误判共 10 组断言；`scripts/visual-check.mjs` 扩展设置页两项新控件的保存与恢复默认断言。 |

验证：`npm run check` 通过；`npm run test:trim-paper` 通过；`npm run check:visual` **39 项全部通过**。设置页下拉框截图抽查与输入框样式一致。

## 11. 带空格行内公式渲染修复（2026-12-24）

| 项目 | 改动 |
| --- | --- |
| 根因 | `public/math.js` 的 `MATH_SPLIT_RE` 行内分支用 `(?!\s)` 与 `(?<![\s\\])` 禁止 `$` 首尾出现空白（原为防止 `$5` 价格误判）。模型输出的 `$ \mathrm{TCPA}>0 $`、`$ \hat{\mathbf p}_{\mathrm{rel}} $` 等在首尾各带一个空格，导致整段行内公式不被识别、LaTeX 原文残留；当一行内有多个这类公式时还会跨公式错误配对，把中文吞进公式。独立公式 `$$ ... $$` 分支不受此限制，因此出现「独立公式能渲染、行内公式不渲染」的现象。 |
| 修复 | `MATH_SPLIT_RE` 增加行内分支 `(?<![\\$])\$[ \t]+[^$\n]+?[ \t]+\$` 允许首尾水平空格；带空格形式要求正文含 LaTeX 命令或数学符号（`MATH_HINT`）才认定为公式；`looksLikeMoney` 扩展识别 `$5 and $10` 这类价格区间并排除含数学特征的内容，避免误伤货币。 |
| 回归 | `scripts/visual-check.mjs` 新增「带空格行内公式渲染且货币不误判」断言，用截图同类样本验证 8 处公式全部渲染、0 个 KaTeX 报错、仅货币文本保留 `$`。 |

验证：`npm run check` 通过；`npm run test:trim-paper` 通过；`npm run check:visual` **40 项全部通过**。
