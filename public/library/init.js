/**
 * 书架与论文库前端装配入口：注册共享侧栏文件树、书架主视图与 openPaperIn 协调器。
 */
import { initTreeView, renderTree } from './tree-view.js';
import { initShelfView } from '../shelf/view.js';
import { openPaperIn } from './open-coordinator.js';
import { setActiveTrashCleaner } from './actions.js';

window.paperlens = window.paperlens || {};
window.paperlens.openPaperIn = openPaperIn;
window.paperlens.refreshLibraryTree = renderTree;
window.paperlens.registerActiveTrashCleaner = (fn) => setActiveTrashCleaner(fn);

initShelfView();
initTreeView();
