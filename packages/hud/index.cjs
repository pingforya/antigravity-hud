'use strict';

/**
 * Antigravity HUD & Persona Switcher Package Entry
 * - Deploys the official agy-hud plugin (Hooks + Telemetry Sidecar) to ~/.gemini/config/plugins/agy-hud
 * - Builds renderer preload (Topbar + Composer Footer HUD + New Chat Persona Pill) and main-process IPC bundles
 * - Provides cross-platform app.asar discovery and HUD injection state inspection
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const parser = require('./plugin/scripts/telemetry-parser.cjs');
const { pruneOldTimingFiles } = require('./plugin/scripts/hud-hook.cjs');

const HUD_DIR = __dirname;
const RUNTIME_PATH = path.join(HUD_DIR, 'runtime', 'hud-runtime.js');
const PERSONA_RUNTIME_PATH = path.join(HUD_DIR, 'runtime', 'new-chat-persona.js');
const PLUGIN_SRC_DIR = path.join(HUD_DIR, 'plugin');
const PARSER_SRC_PATH = path.join(PLUGIN_SRC_DIR, 'scripts', 'telemetry-parser.cjs');

const HUD_MARKER_START = '// --- Antigravity HUD Telemetry Injection Start ---';
const HUD_MARKER_END = '// --- Antigravity HUD Telemetry Injection End ---';

function getGlobalPluginTargetDir() {
  if (process.env.AGY_HUD_PLUGIN_DIR) return process.env.AGY_HUD_PLUGIN_DIR;
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-hud');
}

function getCandidateAsarPaths(platform = os.platform(), homedir = os.homedir()) {
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    return [
      path.join(localAppData, 'Programs', 'antigravity', 'resources', 'app.asar'),
      path.join(programFiles, 'antigravity', 'resources', 'app.asar'),
      path.join(programFiles, 'Google Antigravity', 'resources', 'app.asar'),
      path.join(homedir, 'AppData', 'Roaming', 'antigravity', 'resources', 'app.asar')
    ];
  } else if (platform === 'darwin') {
    return [
      '/Applications/Antigravity.app/Contents/Resources/app.asar',
      path.join(homedir, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app.asar')
    ];
  }
  return [
    '/opt/antigravity/resources/app.asar',
    '/usr/lib/antigravity/resources/app.asar',
    path.join(homedir, '.local', 'share', 'antigravity', 'resources', 'app.asar')
  ];
}

function findAsarPath(customPath) {
  if (customPath) {
    const resolved = path.resolve(customPath);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      const candidates = [
        path.join(resolved, 'resources', 'app.asar'),
        path.join(resolved, 'Contents', 'Resources', 'app.asar'),
        path.join(resolved, 'app.asar')
      ];
      return candidates.find((p) => fs.existsSync(p)) || null;
    }
    return fs.existsSync(resolved) ? resolved : null;
  }
  for (const p of getCandidateAsarPaths()) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function getHudBundleScript() {
  const runtimeCode = fs.readFileSync(RUNTIME_PATH, 'utf8');
  const personaCode = fs.readFileSync(PERSONA_RUNTIME_PATH, 'utf8');
  const personaInjection = "\n(function() {\n  var injected = false;\n  try {\n    if (electron_1.contextBridge && typeof electron_1.contextBridge.executeInMainWorld === 'function') {\n      electron_1.contextBridge.executeInMainWorld({ func: function () {\n" + personaCode + "\n      } });\n      injected = true;\n    }\n  } catch (_) {}\n  if (!injected) {\n    try {\n      if (electron_1.webFrame && typeof electron_1.webFrame.executeJavaScript === 'function') {\n        electron_1.webFrame.executeJavaScript(" + JSON.stringify(personaCode) + ").catch(function(e) { console.error('[AGY-PERSONA]', e); });\n      }\n    } catch (e) { console.error('[AGY-PERSONA]', e); }\n  }\n})();\n";
  return `\n${HUD_MARKER_START}\n(function() {\n  try {\n    if (typeof window !== 'undefined' && window.top && window.top !== window.self) return;\n    if (typeof process !== 'undefined' && Array.isArray(process.argv) && process.argv.some(function(a) { return String(a).indexOf('--agy-backend=ssh') === 0; })) return;\n    if (typeof electron_1 !== 'undefined' && electron_1.ipcRenderer && typeof window !== 'undefined') {\n      window.__AGY_HUD_FETCH__ = function(convId) {\n        return electron_1.ipcRenderer.invoke('agy-hud:get-telemetry', convId);\n      };\n      var personaBridge = {\n        getDefault: function() { return electron_1.ipcRenderer.invoke('agy-hud:persona', { action: 'getDefault' }); },\n        getMode: function(convId) { return electron_1.ipcRenderer.invoke('agy-hud:persona', { action: 'get', conversationId: convId }); },\n        setMode: function(convId, mode) { return electron_1.ipcRenderer.invoke('agy-hud:persona', { action: 'set', conversationId: convId, mode: mode }); },\n        stageNew: function(mode, token) { return electron_1.ipcRenderer.invoke('agy-hud:persona', { action: 'stageNew', mode: mode, token: token }); },\n        commitNew: function(convId, mode, token) { return electron_1.ipcRenderer.invoke('agy-hud:persona', { action: 'commitNew', conversationId: convId, mode: mode, token: token }); },\n        cancelNew: function(token) { return electron_1.ipcRenderer.invoke('agy-hud:persona', { action: 'cancelNew', token: token }); }\n      };\n      window.__AGY_PERSONA_BRIDGE__ = personaBridge;\n      try {\n        if (electron_1.contextBridge && typeof electron_1.contextBridge.exposeInMainWorld === 'function') {\n          electron_1.contextBridge.exposeInMainWorld('__AGY_PERSONA_BRIDGE__', personaBridge);\n        }\n      } catch (_) {}\n    }\n${runtimeCode}\n${personaInjection}\n  } catch (e) {\n    console.error('[AGY-HUD] Injection error:', e);\n  }\n})();\n${HUD_MARKER_END}\n`;
}

function getMainIpcScript() {
  return `\n${HUD_MARKER_START}\n(function() {\n  try {\n    const fs = require('fs');\n    const path = require('path');\n    const os = require('os');\n    if (process.platform === 'win32') {\n      try {\n        const lsMod = require('./languageServer');\n        if (lsMod && typeof lsMod.killLanguageServer === 'function' && !lsMod.killLanguageServer.__agyTreeCleanupWrapped) {\n          const origKillLs = lsMod.killLanguageServer;\n          const wrappedKillLs = async function(...args) {\n            try {\n              if (typeof lsMod.setIntentionalTermination === 'function') {\n                lsMod.setIntentionalTermination(true);\n              }\n              const lsProc = typeof lsMod.getLsProcess === 'function' ? lsMod.getLsProcess() : null;\n              const pid = (lsProc && Number.isInteger(lsProc.pid))\n                ? lsProc.pid\n                : (typeof lsMod.getLanguageServerPid === 'function' ? lsMod.getLanguageServerPid() : null);\n              if (Number.isInteger(pid) && pid > 0) {\n                const taskkillBin = process.env\n                  ? path.join(process.env.SystemRoot || 'C:\\\\Windows', 'System32', 'taskkill.exe')\n                  : 'taskkill';\n                // taskkill /PID <pid> /T /F\n                require('child_process').execFileSync(taskkillBin, ['/PID', String(pid), '/T', '/F'], {\n                  windowsHide: true,\n                  timeout: 5000,\n                  stdio: 'ignore'\n                });\n              }\n            } catch (_) {}\n            return origKillLs.apply(this, args);\n          };\n          wrappedKillLs.__agyTreeCleanupWrapped = true;\n          lsMod.killLanguageServer = wrappedKillLs;\n        }\n      } catch (_) {}\n    }\n    const pluginDir = (typeof process !== 'undefined' && process.env && process.env.AGY_HUD_PLUGIN_DIR)\n      ? process.env.AGY_HUD_PLUGIN_DIR\n      : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-hud');\n    const extPath = path.join(pluginDir, 'scripts', 'telemetry-parser.cjs');\n    let hudParser = require('./agyHudTelemetryParser.cjs');\n    let loadedMtime = 0;\n    const getHudParser = function() {\n      try {\n        const mtime = fs.statSync(extPath).mtimeMs;\n        if (mtime !== loadedMtime) {\n          const resolvedExt = require.resolve(extPath);\n          delete require.cache[resolvedExt];\n          const mod = require(resolvedExt);\n          if (mod && typeof mod.parseConversationTelemetry === 'function') {\n            hudParser = mod;\n            loadedMtime = mtime;\n          }\n        }\n      } catch (_) {}\n      return hudParser;\n    };\n    const personaExtPath = path.join(pluginDir, 'scripts', 'persona-mode.cjs');\n    let personaMod = null;\n    let personaMtime = 0;\n    const getPersonaMod = function() {\n      try {\n        const mtime = fs.statSync(personaExtPath).mtimeMs;\n        if (mtime !== personaMtime || !personaMod) {\n          const resolvedPersona = require.resolve(personaExtPath);\n          delete require.cache[resolvedPersona];\n          const mod = require(resolvedPersona);\n          if (mod && typeof mod.getMode === 'function') {\n            personaMod = mod;\n            personaMtime = mtime;\n          }\n        }\n      } catch (_) {}\n      return personaMod;\n    };\n    const isTrustedTopSender = function(ev) {\n      if (!ev || !ev.sender || !ev.senderFrame) return false;\n      if (typeof ev.sender.getType !== 'function' || ev.sender.getType() !== 'window') return false;\n      if (ev.senderFrame.parent) return false;\n      if (!ev.sender.mainFrame || ev.senderFrame !== ev.sender.mainFrame) return false;\n      return true;\n    };\n    const defaultPersona = function() {\n      const envVal = String((typeof process !== 'undefined' && process.env && process.env.AGY_HUD_DEFAULT_PERSONA) || '').trim().toLowerCase();\n      return (envVal === 'hakimi' || envVal === 'normal') ? envVal : 'hakimi';\n    };\n    const fallbackPersonaDir = function() {\n      return (typeof process !== 'undefined' && process.env && process.env.AGY_HUD_DATA_DIR)\n        || path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agy-hud', 'telemetry', 'data');\n    };\n    const schedTimeout = typeof setTimeout === 'function' ? setTimeout : require('timers').setTimeout;\n    const fallbackWriteAtomic = async function(file, obj) {\n      await fs.promises.mkdir(path.dirname(file), { recursive: true });\n      const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);\n      try {\n        await fs.promises.writeFile(tmp, JSON.stringify(obj) + '\\n', 'utf8');\n        for (let attempt = 0; attempt < 4; attempt++) {\n          try { await fs.promises.rename(tmp, file); break; }\n          catch (e) {\n            if (attempt === 3 || !e || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;\n            await new Promise((r) => schedTimeout(r, 5 * (attempt + 1)));\n          }\n        }\n      } finally { if (fs.existsSync(tmp)) { try { await fs.promises.unlink(tmp); } catch (_) {} } }\n    };\n    const registerHudIpc = function() {\n      try {\n        electron_1.ipcMain.removeHandler('agy-hud:get-telemetry');\n      } catch (_) {}\n      electron_1.ipcMain.handle('agy-hud:get-telemetry', function(_event, convId) {\n        try {\n          if (!isTrustedTopSender(_event)) return { error: 'forbidden_sender' };\n          if (!convId || typeof convId !== 'string' || (convId !== '__HOME__' && convId !== '__DAILY__' && !/^[0-9a-f-]{36}$/i.test(convId))) {\n            return { error: 'no_conversation' };\n          }\n          const activeParser = getHudParser();\n          const bp = typeof activeParser.getBackendPatchStatus === 'function' ? activeParser.getBackendPatchStatus() : null;\n          const defaultLim = (bp && bp.patched && bp.contextLimit) ? bp.contextLimit : 256000;\n          const getDaily = () => typeof activeParser.getDailyModelUsage === 'function' ? activeParser.getDailyModelUsage() : null;\n          if (convId === '__HOME__' || convId === '__DAILY__') {\n            return { conversationId: convId, contextLimit: defaultLim, backendPatch: bp, dailyUsage: getDaily(), stepCount: 0, plannerStepCount: 0, topConsumers: [] };\n          }\n          const targetId = convId;\n          const t = activeParser.parseConversationTelemetry(targetId);\n          if (!t) return { conversationId: targetId, contextLimit: defaultLim, backendPatch: bp, dailyUsage: getDaily(), stepCount: 0, plannerStepCount: 0, topConsumers: [] };\n          return typeof activeParser.summarizeTelemetry === 'function' ? activeParser.summarizeTelemetry(t) : t;\n        } catch (err) {\n          return { error: String((err && err.message) || err) };\n        }\n      });\n      try {\n        electron_1.ipcMain.removeHandler('agy-hud:persona');\n      } catch (_) {}\n      electron_1.ipcMain.handle('agy-hud:persona', async function(_event, req) {\n        try {\n          if (!isTrustedTopSender(_event)) return { ok: false, error: 'forbidden_sender' };\n          const r = req && typeof req === 'object' ? req : {};\n          const action = String(r.action || '');\n          const idOk = typeof r.conversationId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(r.conversationId);\n          const modeOk = r.mode === 'hakimi' || r.mode === 'normal';\n          const pm = getPersonaMod();\n          if (action === 'getDefault') {\n            return { ok: true, mode: (pm && typeof pm.defaultPersonaMode === 'function') ? pm.defaultPersonaMode() : defaultPersona() };\n          }\n          if (action === 'get') {\n            if (!idOk) return { ok: false, error: 'invalid_conversation_id' };\n            if (pm && typeof pm.getModeAsync === 'function') return { ok: true, mode: await pm.getModeAsync(r.conversationId) };\n            if (pm && typeof pm.getMode === 'function') return { ok: true, mode: pm.getMode(r.conversationId) };\n            const fPath = path.join(fallbackPersonaDir(), 'persona_' + r.conversationId.toLowerCase() + '.json');\n            try {\n              const s = JSON.parse(await fs.promises.readFile(fPath, 'utf8'));\n              if (!s || (s.mode !== 'hakimi' && s.mode !== 'normal')) return { ok: false, error: 'corrupted_persona_state' };\n              return { ok: true, mode: s.mode };\n            } catch (e) {\n              if (e && e.code === 'ENOENT') return { ok: true, mode: defaultPersona() };\n              return { ok: false, error: String((e && e.message) || e) };\n            }\n          }\n          if (action === 'set') {\n            if (!idOk || !modeOk) return { ok: false, error: 'invalid_args' };\n            if (pm && typeof pm.setModeAsync === 'function') return { ok: true, mode: await pm.setModeAsync(r.conversationId, r.mode) };\n            if (pm && typeof pm.setMode === 'function') return { ok: true, mode: pm.getMode(r.conversationId) };\n            await fallbackWriteAtomic(path.join(fallbackPersonaDir(), 'persona_' + r.conversationId.toLowerCase() + '.json'), { mode: r.mode });\n            return { ok: true, mode: r.mode };\n          }\n          if (action === 'stageNew') {\n            if (!modeOk) return { ok: false, error: 'invalid_mode' };\n            if (pm && typeof pm.stagePendingNewChatAsync === 'function') {\n              const res = await pm.stagePendingNewChatAsync(r.mode, r.token);\n              return { ok: true, token: res.token, mode: res.mode };\n            }\n            if (pm && typeof pm.stagePendingNewChat === 'function') {\n              const res = pm.stagePendingNewChat(r.mode, r.token);\n              return { ok: true, token: res.token, mode: res.mode };\n            }\n            if (r.token !== undefined && r.token !== null && (typeof r.token !== 'string' || /[\\r\\n\\0]/.test(r.token))) {\n              return { ok: false, error: 'invalid_token' };\n            }\n            const tok = (typeof r.token === 'string' && r.token.trim()) ? r.token.trim().slice(0, 80) : String(Date.now());\n            const pFile = path.join(fallbackPersonaDir(), 'pending_new_chats.json');\n            let items = [];\n            try {\n              const raw = JSON.parse(await fs.promises.readFile(pFile, 'utf8'));\n              items = (Array.isArray(raw && raw.items) ? raw.items : []).filter(x => x && Date.now() - x.createdAtMs <= 45000 && x.token !== tok);\n            } catch (_) {}\n            items.push({ token: tok, mode: r.mode, createdAtMs: Date.now(), claimedBy: null });\n            await fallbackWriteAtomic(pFile, { items: items.slice(-12) });\n            return { ok: true, token: tok, mode: r.mode };\n          }\n          if (action === 'commitNew') {\n            if (!idOk || !modeOk) return { ok: false, error: 'invalid_args' };\n            if (pm && typeof pm.commitPendingNewChatAsync === 'function') {\n              return { ok: true, mode: await pm.commitPendingNewChatAsync(r.conversationId, r.mode, r.token) };\n            }\n            if (pm && typeof pm.commitPendingNewChat === 'function') {\n              return { ok: true, mode: pm.commitPendingNewChat(r.conversationId, r.mode, r.token) };\n            }\n            const normId = r.conversationId.toLowerCase();\n            await fallbackWriteAtomic(path.join(fallbackPersonaDir(), 'persona_' + normId + '.json'), { mode: r.mode });\n            const cleanTok = (typeof r.token === 'string' && !/[\\r\\n\\0]/.test(r.token)) ? r.token.trim().slice(0, 80) : '';\n            const pFile = path.join(fallbackPersonaDir(), 'pending_new_chats.json');\n            try {\n              const raw = JSON.parse(await fs.promises.readFile(pFile, 'utf8'));\n              const prevItems = Array.isArray(raw && raw.items) ? raw.items : [];\n              const nextItems = prevItems.filter(x => x && Date.now() - x.createdAtMs <= 45000 && (!cleanTok || x.token !== cleanTok) && x.claimedBy !== normId);\n              if (nextItems.length !== prevItems.length) await fallbackWriteAtomic(pFile, { items: nextItems });\n            } catch (_) {}\n            return { ok: true, mode: r.mode };\n          }\n          if (action === 'cancelNew') {\n            if (pm && typeof pm.cancelPendingNewChatAsync === 'function') {\n              await pm.cancelPendingNewChatAsync(r.token);\n              return { ok: true };\n            }\n            if (pm && typeof pm.cancelPendingNewChat === 'function') {\n              pm.cancelPendingNewChat(r.token);\n              return { ok: true };\n            }\n            const cleanTok = (typeof r.token === 'string' && r.token.trim() && !/[\\r\\n\\0]/.test(r.token)) ? r.token.trim().slice(0, 80) : '';\n            if (cleanTok) {\n              const pFile = path.join(fallbackPersonaDir(), 'pending_new_chats.json');\n              try {\n                const raw = JSON.parse(await fs.promises.readFile(pFile, 'utf8'));\n                const prevItems = Array.isArray(raw && raw.items) ? raw.items : [];\n                const nextItems = prevItems.filter(x => x && Date.now() - x.createdAtMs <= 45000 && x.token !== cleanTok);\n                if (nextItems.length !== prevItems.length) await fallbackWriteAtomic(pFile, { items: nextItems });\n              } catch (_) {}\n            }\n            return { ok: true };\n          }\n          return { ok: false, error: 'unknown_action' };\n        } catch (err) {\n          return { ok: false, error: String((err && err.message) || err) };\n        }\n      });\n    };\n    if (electron_1 && electron_1.ipcMain) {\n      registerHudIpc();\n    } else if (electron_1 && electron_1.app && typeof electron_1.app.whenReady === 'function') {\n      electron_1.app.whenReady().then(registerHudIpc);\n    }\n  } catch (e) {\n    console.error('[AGY-HUD] Main IPC injection error:', e);\n  }\n})();\n${HUD_MARKER_END}\n`;
}

function cleanupLegacyTelemetrySnapshots() {
  let removed = 0;
  try {
    const dataDir = parser.getTelemetryDataDir();
    if (!fs.existsSync(dataDir)) return 0;
    for (const name of fs.readdirSync(dataDir)) {
      if (name === 'live_telemetry.json' || /^conv_[0-9a-f-]{36}\.json$/i.test(name)) {
        try { fs.rmSync(path.join(dataDir, name), { force: true }); removed++; } catch (_) {}
      }
    }
    removed += pruneOldTimingFiles(dataDir);
  } catch (_) {}
  return removed;
}

const PRESERVED_PLUGIN_REL_PATHS = new Set(['assets/hakimi-memory.local.md']);

function pruneStalePluginEntries(srcDir, dstDir, relPrefix = '') {
  if (!fs.existsSync(dstDir)) return;
  for (const entry of fs.readdirSync(dstDir)) {
    const rel = relPrefix ? `${relPrefix}/${entry}` : entry;
    if (PRESERVED_PLUGIN_REL_PATHS.has(rel)) continue;
    const srcEntry = path.join(srcDir, entry);
    const dstEntry = path.join(dstDir, entry);
    const srcExists = fs.existsSync(srcEntry);
    const dstStat = fs.lstatSync(dstEntry);
    const srcStat = srcExists ? fs.lstatSync(srcEntry) : null;
    if (!srcExists || dstStat.isDirectory() !== srcStat.isDirectory()) {
      const hasPreservedChild = dstStat.isDirectory() && Array.from(PRESERVED_PLUGIN_REL_PATHS).some((p) => p.startsWith(`${rel}/`));
      if (hasPreservedChild) {
        pruneStalePluginEntries(srcEntry, dstEntry, rel);
      } else {
        try { fs.rmSync(dstEntry, { recursive: true, force: true }); } catch (_) {}
      }
    } else if (dstStat.isDirectory()) {
      pruneStalePluginEntries(srcEntry, dstEntry, rel);
    }
  }
}

function copyFileAtomic(srcPath, dstPath) {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  const tmpPath = `${dstPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.copyFileSync(srcPath, tmpPath);
    fs.renameSync(tmpPath, dstPath);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch (_) {}
  }
}

function filesDiffer(fileA, fileB) {
  if (!fs.existsSync(fileB)) return true;
  try {
    return !fs.readFileSync(fileA).equals(fs.readFileSync(fileB));
  } catch (_) {
    return true;
  }
}

function syncPluginFiles(srcDir, dstDir, relPrefix = '') {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const srcEntry = path.join(srcDir, entry.name);
    const dstEntry = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      syncPluginFiles(srcEntry, dstEntry, rel);
    } else if (entry.isFile()) {
      if (PRESERVED_PLUGIN_REL_PATHS.has(rel) && fs.existsSync(dstEntry)) {
        continue;
      }
      if (filesDiffer(srcEntry, dstEntry)) {
        copyFileAtomic(srcEntry, dstEntry);
      }
    }
  }
}

function installPlugin() {
  const targetDir = getGlobalPluginTargetDir();
  fs.mkdirSync(targetDir, { recursive: true });
  pruneStalePluginEntries(PLUGIN_SRC_DIR, targetDir);
  syncPluginFiles(PLUGIN_SRC_DIR, targetDir);

  const removed = cleanupLegacyTelemetrySnapshots();

  console.log('[OK] [1/2] 已部署插件 (计时 Hook + 遥测侧边栏):');
  console.log(`   - 全局目录: ${targetDir}`);
  if (removed > 0) console.log(`   - 已清理旧版/过期遥测文件 ${removed} 个`);
  return targetDir;
}

function readAsarHeader(fd, fileSize) {
  const pre = Buffer.alloc(16);
  if (fs.readSync(fd, pre, 0, 16, 0) !== 16) return null;
  if (pre.readUInt32LE(0) !== 4) return null;
  const headerPickleLen = pre.readUInt32LE(4);
  const headerPayloadLen = pre.readUInt32LE(8);
  const jsonLen = pre.readUInt32LE(12);
  if (headerPickleLen < 8 || headerPickleLen > fileSize - 8) return null;
  if (headerPayloadLen !== headerPickleLen - 4 || jsonLen < 2 || jsonLen > headerPayloadLen - 4) return null;
  const jsonBuf = Buffer.alloc(jsonLen);
  if (fs.readSync(fd, jsonBuf, 0, jsonLen, 16) !== jsonLen) return null;
  return { base: 8 + headerPickleLen, root: JSON.parse(jsonBuf.toString('utf8')) };
}

function readAsarEntryFromFd(fd, fileSize, header, relPath) {
  let node = header.root;
  for (const part of String(relPath).split('/').filter(Boolean)) {
    if (!node || !node.files || !node.files[part]) return null;
    node = node.files[part];
  }
  if (!node || node.files || node.unpacked) return null;
  const size = Number(node.size || 0);
  const start = header.base + Number(node.offset);
  const end = start + size;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < header.base || end < start || end > fileSize) {
    return null;
  }
  const buf = Buffer.alloc(size);
  if (size > 0 && fs.readSync(fd, buf, 0, size, start) !== size) return null;
  return buf.toString('utf8');
}

function isAsarHudPatched(asarPath) {
  if (!asarPath || !fs.existsSync(asarPath)) return false;
  let fd;
  try {
    const stat = fs.statSync(asarPath);
    if (!stat.isFile() || stat.size < 16) return false;
    fd = fs.openSync(asarPath, 'r');
    const header = readAsarHeader(fd, stat.size);
    if (!header) return false;
    const preload = readAsarEntryFromFd(fd, stat.size, header, 'dist/preload.js');
    if (!preload || !preload.includes('Antigravity HUD Telemetry Injection')) return false;
    const ipc = readAsarEntryFromFd(fd, stat.size, header, 'dist/ipcHandlers.js');
    if (!ipc || !ipc.includes('Antigravity HUD Telemetry Injection')) return false;
    const parserText = readAsarEntryFromFd(fd, stat.size, header, 'dist/agyHudTelemetryParser.cjs');
    if (!parserText || !parserText.includes('summarizeTelemetry')) return false;
    return true;
  } catch (_) {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

module.exports = {
  HUD_DIR,
  RUNTIME_PATH,
  PERSONA_RUNTIME_PATH,
  PLUGIN_SRC_DIR,
  PARSER_SRC_PATH,
  HUD_MARKER_START,
  HUD_MARKER_END,
  getGlobalPluginTargetDir,
  getCandidateAsarPaths,
  findAsarPath,
  getHudBundleScript,
  getMainIpcScript,
  cleanupLegacyTelemetrySnapshots,
  installPlugin,
  isAsarHudPatched
};
