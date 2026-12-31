/**
 * ONNX Runtime WASM 单例与串行推理队列。
 * 选 WASM 而非 onnxruntime-node 原生插件：Electron 主进程用 ELECTRON_RUN_AS_NODE 启动，
 * 原生 .node 会遇到 ABI 不匹配；WASM 包纯 JS/WASM，三平台打包零编译、零 ABI 风险。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { ensureModel } from './models.mjs';

const require = createRequire(import.meta.url);
let ortPromise = null;
const sessions = new Map();
let queue = Promise.resolve();

async function getOrt() {
  if (!ortPromise) {
    ortPromise = (async () => {
      const ort = await import('onnxruntime-web');
      const entry = require.resolve('onnxruntime-web');
      const dist = path.dirname(entry);
      ort.env.wasm.wasmPaths = pathToFileURL(dist + path.sep).href;
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.simd = true;
      // 避免模型较大时 ORT 预分配过多内存
      return ort;
    })();
  }
  return ortPromise;
}

/** 获取（并缓存）某个模型的推理会话 */
async function getSession(name) {
  if (sessions.has(name)) return sessions.get(name);
  const file = await ensureModel(name);
  const ort = await getOrt();
  const session = await ort.InferenceSession.create(file, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  sessions.set(name, session);
  return session;
}

/** 串行执行推理，避免并发时 ORT 线程竞争与内存冲高 */
export function runInference(name, feedsFactory) {
  const task = queue.then(async () => {
    const session = await getSession(name);
    const ort = await getOrt();
    const feeds = feedsFactory(ort);
    const results = await session.run(feeds);
    const out = {};
    for (const [key, tensor] of Object.entries(results)) {
      out[key] = { data: tensor.data, dims: tensor.dims };
    }
    return out;
  });
  queue = task.catch(() => {});
  return task;
}

/** 释放全部已加载会话（空闲回收或测试用） */
export function releaseSessions() {
  sessions.clear();
}

export { getOrt };
