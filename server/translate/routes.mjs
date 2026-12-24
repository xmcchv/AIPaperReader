/**
 * 翻译接口：批量翻译 / 测试连接 / AI 分段 / 服务目录。
 *
 * 与原 papertrans 的差异只有命名空间（/api/translate/*），旧路径作为别名保留一版：
 *   POST /api/translate, /api/segment, /api/test, GET /api/providers
 */
import { loadConfig, publicConfig, readFileConfig, saveConfig } from '../shared/config.mjs';
import { HttpError, readBody, sendJson } from '../shared/http.mjs';
import { getPref, setPref } from '../paper/db.mjs';
import { publicCatalog, getProvider } from './providers.mjs';
import { segmentPage } from './segment.mjs';
import { listModels, testConnection, translateTexts } from './translate.mjs';

const asError = (err) => ({ error: err?.code || 'translate_failed', message: err?.message || '翻译失败' });

/** 老版本把翻译配置（含明文 Key）存在 prefs 里，这里作为只读兜底 */
function legacyCfg() {
  const prefs = getPref('translate.prefs') || {};
  return prefs.cfg && typeof prefs.cfg === 'object' ? prefs.cfg : {};
}

/** 某个服务商在旧版 prefs 里留下的明文 Key（cfg 或 cfgStore 里都可能有） */
function legacyKeyOf(id) {
  const prefs = getPref('translate.prefs') || {};
  const fromStore = prefs.cfgStore?.[id]?.apiKey;
  if (fromStore) return String(fromStore).trim();
  const cfg = prefs.cfg;
  if (cfg && (!cfg.provider || cfg.provider === id) && cfg.apiKey) return String(cfg.apiKey).trim();
  return '';
}

/**
 * 请求体优先、服务端配置兜底。
 * 合并后前端不必再传任何 Key：Key 只存在于 config.json（密文）与进程内存。
 */
function mergeCfg(bodyCfg = {}, providerHint = '') {
  const cfg = loadConfig();
  const t = cfg.translate || { provider: 'free', providers: {} };
  const id = String(bodyCfg.provider || providerHint || t.provider || 'free');
  const entry = t.providers?.[id] || {};
  const legacy = id === (legacyCfg().provider || '') ? legacyCfg() : {};
  const pick = (incoming, a, b) => {
    const v = typeof incoming === 'string' ? incoming.trim() : '';
    return v || a || b || '';
  };
  const apiKey = pick(bodyCfg.apiKey, entry.api_key, legacy.apiKey);
  return {
    provider: id,
    baseUrl: pick(bodyCfg.baseUrl, entry.base_url, legacy.baseUrl),
    model: pick(bodyCfg.model, entry.model, legacy.model),
    appId: pick(bodyCfg.appId, entry.app_id, legacy.appId),
    disableThinking:
      typeof bodyCfg.disableThinking === 'boolean'
        ? bodyCfg.disableThinking
        : entry.disable_thinking !== false,
    apiKey,
    keySaved: Boolean(entry.encrypted || entry.api_key),
    keyLocked: Boolean(entry.encrypted && !apiKey),
  };
}

/** 与 publicCatalog 的 needsKey 推导保持一致 */
function providerNeedsKey(id) {
  const meta = getProvider(id);
  if (!meta) return true;
  if (meta.needsKey !== undefined) return meta.needsKey;
  return (meta.fields || []).some((f) => f.key === 'apiKey' || f.key === 'appId');
}

/** 服务端存有密文但当前未解锁时抛 423，前端据此弹主密码解锁并自动续翻，而不是误报「没配 Key」 */
function assertKeyUnlocked(merged) {
  if (merged.keyLocked && providerNeedsKey(merged.provider)) {
    const err = new HttpError(
      423,
      '该服务商的 API Key 已加密保存在本机，但服务重启后尚未解锁。请输入主密码解锁（不用重填 Key），解锁后会自动继续翻译。',
    );
    err.code = 'translate_key_locked';
    throw err;
  }
}

export async function handleTranslateApi(req, res, url) {
  const pathname = url.pathname;
  const { method } = req;

  if (method === 'GET' && (pathname === '/api/translate/providers' || pathname === '/api/providers')) {
    sendJson(res, 200, { providers: publicCatalog() });
    return true;
  }

  if (method === 'GET' && pathname === '/api/translate/config') {
    const env = process.env;
    const t = publicConfig().translate || { provider: 'free', providers: {} };
    const current = t.providers?.[t.provider] || {};
    const legacy = legacyCfg();
    const envMap = {
      deepseek: ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY'],
      openai: ['OPENAI_API_KEY'],
      custom: ['OPENAI_API_KEY'],
      gemini: ['GEMINI_API_KEY'],
      claude: ['ANTHROPIC_API_KEY'],
      deepl: ['DEEPL_API_KEY'],
    };
    const envProviders = publicCatalog()
      .filter((p) => p.needsKey && (envMap[p.key] || []).some((k) => Boolean(env[k])))
      .map((p) => p.key);
    const providers = {};
    for (const [pid, e] of Object.entries(t.providers || {})) {
      providers[pid] = {
        ...e,
        key_saved: Boolean(e.key_saved || e.has_key),
        locked: Boolean(e.encrypted && !e.has_key),
        usable:
          !providerNeedsKey(pid) ||
          (pid === 'baidu'
            ? Boolean(e.has_key && e.app_id)
            : Boolean(e.has_key || envProviders.includes(pid))),
      };
    }
    // 已在 config.json 保存过翻译配置时以它为准；旧 prefs.cfg（如残留的 provider:'free'）只在未保存过时兜底
    const fileT = readFileConfig()?.translate;
    const hasSavedTranslate = Boolean(
      fileT && (fileT.provider || (fileT.providers && Object.keys(fileT.providers).length)),
    );
    const effectiveProvider = hasSavedTranslate
      ? t.provider || 'free'
      : t.provider && t.provider !== 'free'
        ? t.provider
        : legacy.provider || t.provider || 'free';
    const effectiveCurrent = hasSavedTranslate ? current : t.providers?.[effectiveProvider] || current;
    sendJson(res, 200, {
      serverKey: Boolean(t.ready || envProviders.length),
      envProviders,
      provider: effectiveProvider,
      baseUrl: effectiveCurrent.base_url || (hasSavedTranslate ? '' : legacy.baseUrl || ''),
      model: effectiveCurrent.model || (hasSavedTranslate ? '' : legacy.model || ''),
      disableThinking: effectiveCurrent.disable_thinking !== false,
      providers,
      locked: Boolean(t.locked),
      config_path: publicConfig().config_path,
    });
    return true;
  }

  // 保存翻译引擎配置：Key 用主密码加密后写进 config.json
  if ((method === 'POST' || method === 'PUT') && pathname === '/api/translate/config') {
    const body = await readBody(req);
    const cfg = body.config && typeof body.config === 'object' ? body.config : {};
    const id = String(body.provider || cfg.provider || '').trim();
    if (!id) throw new HttpError(400, '缺少翻译引擎');
    const patch = {
      passphrase: String(body.passphrase || ''),
      translate: {
        provider: id,
        providers: {
          [id]: {
            clear_key: Boolean(cfg.clearKey),
            // 只在显式提供时写入，避免「只切换引擎」调用把已保存的接口地址/模型/Key 清成空串
            ...(cfg.baseUrl !== undefined ? { base_url: String(cfg.baseUrl ?? '') } : {}),
            ...(cfg.model !== undefined ? { model: String(cfg.model ?? '') } : {}),
            ...(cfg.appId !== undefined ? { app_id: String(cfg.appId ?? '') } : {}),
            ...(cfg.disableThinking !== undefined ? { disable_thinking: Boolean(cfg.disableThinking) } : {}),
            ...(cfg.apiKey !== undefined ? { api_key: String(cfg.apiKey ?? '') } : {}),
          },
        },
      },
    };
    // 旧版把 Key 明文存在 prefs 里：这次输入主密码保存时顺手迁移，迁完就删掉明文
    const legacyKey = legacyKeyOf(id);
    if (!cfg.apiKey && legacyKey) patch.translate.providers[id].api_key = legacyKey;
    try {
      const out = saveConfig(patch);
      // 保存成功后清理旧版 prefs.cfg（含无 Key 的 {provider:'free'} 残留，否则它会在 GET /config 里盖过新引擎）
      const prefs = getPref('translate.prefs') || {};
      let prefsChanged = false;
      if (prefs.cfg) {
        delete prefs.cfg;
        prefsChanged = true;
      }
      if (prefs.cfgStore?.[id]?.apiKey) {
        prefs.cfgStore[id] = { ...prefs.cfgStore[id], apiKey: '' };
        prefsChanged = true;
      }
      if (prefsChanged) setPref('translate.prefs', prefs);
      sendJson(res, 200, { ok: true, translate: out.translate });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message || '保存失败' });
    }
    return true;
  }

  if (method === 'POST' && (pathname === '/api/translate/batch' || pathname === '/api/translate')) {
    const { texts, config, fresh } = await readBody(req);
    if (!Array.isArray(texts) || !texts.length) {
      throw new HttpError(400, '缺少待翻译文本');
    }
    if (texts.length > 40) throw new HttpError(400, '单次最多 40 段');
    if (texts.some((t) => typeof t !== 'string' || !t.trim())) throw new HttpError(400, '文本内容不合法');
    try {
      const merged = mergeCfg(config);
      assertKeyUnlocked(merged);
      const out = await translateTexts(texts, merged, { fresh: Boolean(fresh) });
      sendJson(res, 200, out);
    } catch (err) {
      const status = Number(err?.status) || 500;
      if (status >= 500) console.error('[translate]', err.message);
      sendJson(res, status, asError(err));
    }
    return true;
  }

  if (method === 'POST' && (pathname === '/api/translate/models' || pathname === '/api/models')) {
    const body = await readBody(req);
    try {
      const merged = mergeCfg(body?.config || {});
      assertKeyUnlocked(merged);
      sendJson(res, 200, await listModels(merged));
    } catch (err) {
      sendJson(res, Number(err?.status) || 500, asError(err));
    }
    return true;
  }
  if (method === 'POST' && (pathname === '/api/translate/test' || pathname === '/api/test')) {
    const body = await readBody(req);
    try {
      const merged = mergeCfg(body?.config || {});
      assertKeyUnlocked(merged);
      sendJson(res, 200, await testConnection(merged));
    } catch (err) {
      sendJson(res, Number(err?.status) || 500, asError(err));
    }
    return true;
  }

  if (method === 'POST' && (pathname === '/api/translate/segment' || pathname === '/api/segment')) {
    const { lines, columns, config } = await readBody(req);
    if (!Array.isArray(lines) || !lines.length) throw new HttpError(400, '缺少待分段的文本行');
    try {
      const merged = mergeCfg(config);
      assertKeyUnlocked(merged);
      sendJson(res, 200, await segmentPage({ lines, columns }, merged));
      segErrorLogged = 0;
    } catch (err) {
      const status = Number(err?.status) || 500;
      // 整篇每页都失败时别刷屏，前 3 条足够定位
      if (status >= 500 && segErrorLogged < 3) {
        segErrorLogged += 1;
        console.error('[segment]', err.message);
      }
      sendJson(res, status, asError(err));
    }
    return true;
  }

  return false;
}

let segErrorLogged = 0;
