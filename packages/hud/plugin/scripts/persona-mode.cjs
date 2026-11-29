'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const PENDING_TTL_MS = 45 * 1000;
const LOCK_STALE_MS = 5000;
const TRANSCRIPT_HEAD_BYTES = 131072;
const SUBAGENT_MSG_RE = /\[Message\]\s+timestamp=.*?\bsender=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const SUBAGENT_REMINDER_RE = /<subagent_reminder>/i;
const SLEEP_I32 = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
const SLEEP_I64 = typeof SharedArrayBuffer === 'function' && typeof BigInt64Array === 'function'
  ? new BigInt64Array(new SharedArrayBuffer(8))
  : null;

const validId = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
const validMode = (mode) => mode === 'hakimi' || mode === 'normal';

function defaultPersonaMode() {
  const envDefault = String(process.env.AGY_HUD_DEFAULT_PERSONA || '').trim().toLowerCase();
  return validMode(envDefault) ? envDefault : 'hakimi';
}

let sqliteLoaded = false;
let DatabaseSync = null;
function getDatabaseSync() {
  if (!sqliteLoaded) {
    sqliteLoaded = true;
    try {
      ({ DatabaseSync } = require('node:sqlite'));
    } catch (_) {}
  }
  return DatabaseSync;
}

function openReadOnlyDb(DbSync, dbPath) {
  try {
    return new DbSync(dbPath, { readOnly: true, timeout: 250 });
  } catch (err) {
    if (
      err &&
      (err instanceof TypeError ||
        err.code === 'ERR_INVALID_ARG_TYPE' ||
        err.code === 'ERR_INVALID_ARG_VALUE' ||
        /timeout|option/i.test(String(err.message || '')))
    ) {
      const db = new DbSync(dbPath, { readOnly: true });
      try { db.exec('PRAGMA busy_timeout = 250'); } catch (_) {}
      return db;
    }
    throw err;
  }
}

function sleepSync(ms) {
  const boundedMs = Math.min(Math.max(0, Number(ms) || 0), 1000);
  if (boundedMs <= 0) return;
  if (SLEEP_I32) {
    try {
      Atomics.wait(SLEEP_I32, 0, 0, boundedMs);
      return;
    } catch (_) {}
  }
  if (SLEEP_I64) {
    try {
      Atomics.wait(SLEEP_I64, 0, 0n, boundedMs);
      return;
    } catch (_) {}
  }
  // Bounded safety exit when Atomics.wait is disallowed on the current thread
  const end = Date.now() + Math.min(boundedMs, 25);
  let guard = 0;
  while (Date.now() < end && guard < 100000) {
    guard++;
  }
}

function sleepAsync(ms) {
  const boundedMs = Math.min(Math.max(0, Number(ms) || 0), 1000);
  if (boundedMs <= 0) return Promise.resolve();
  return new Promise((r) => setTimeout(r, boundedMs));
}

function dataDir() {
  return process.env.AGY_HUD_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agy-hud', 'telemetry', 'data');
}

function modeFile(id) {
  if (!validId(id)) throw Error('需要当前聊天 ID');
  return path.join(dataDir(), 'persona_' + id.toLowerCase() + '.json');
}

function pendingFile() {
  return path.join(dataDir(), 'pending_new_chats.json');
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj) + '\n', 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmp, file);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY') && attempt < 3) {
          sleepSync(5 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    if (fs.existsSync(tmp)) {
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
  }
}

async function writeJsonAtomicAsync(file, obj) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomUUID();
  try {
    await fsp.writeFile(tmp, JSON.stringify(obj) + '\n', 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await fsp.rename(tmp, file);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY') && attempt < 3) {
          await sleepAsync(5 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    try { await fsp.unlink(tmp); } catch (_) {}
  }
}

function tryEvictStaleLockSync(lockFile) {
  try {
    const st = fs.statSync(lockFile);
    if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
      const stConfirm = fs.statSync(lockFile);
      if (stConfirm.mtimeMs === st.mtimeMs && Date.now() - stConfirm.mtimeMs > LOCK_STALE_MS) {
        const stalePath = `${lockFile}.stale-${process.pid}-${Date.now()}`;
        fs.renameSync(lockFile, stalePath);
        try { fs.unlinkSync(stalePath); } catch (_) {}
        return true;
      }
    }
  } catch (_) {}
  return false;
}

async function tryEvictStaleLockAsync(lockFile) {
  try {
    const st = await fsp.stat(lockFile);
    if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
      const stConfirm = await fsp.stat(lockFile);
      if (stConfirm.mtimeMs === st.mtimeMs && Date.now() - stConfirm.mtimeMs > LOCK_STALE_MS) {
        const stalePath = `${lockFile}.stale-${process.pid}-${Date.now()}`;
        await fsp.rename(lockFile, stalePath);
        try { await fsp.unlink(stalePath); } catch (_) {}
        return true;
      }
    }
  } catch (_) {}
  return false;
}

function withPendingLock(fn) {
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  const lockFile = path.join(dir, 'pending_new_chats.lock');
  let fd = null;
  const deadline = Date.now() + 1500;
  let delay = 4;
  while (true) {
    try {
      fd = fs.openSync(lockFile, 'wx');
      try {
        fs.writeSync(fd, `${process.pid}:${Date.now()}\n`);
      } catch (writeErr) {
        try { fs.closeSync(fd); } catch (_) {}
        try { fs.unlinkSync(lockFile); } catch (_) {}
        fd = null;
        throw writeErr;
      }
      break;
    } catch (err) {
      if (err && (err.code === 'EEXIST' || err.code === 'EPERM' || err.code === 'EACCES')) {
        if (tryEvictStaleLockSync(lockFile)) {
          continue;
        }
        if (Date.now() < deadline) {
          sleepSync(delay);
          delay = Math.min(40, delay * 2);
          continue;
        }
        throw new Error('Pending new-chat lock timeout');
      }
      throw err;
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
      try { fs.unlinkSync(lockFile); } catch (_) {}
    }
  }
}

async function withPendingLockAsync(fn) {
  const dir = dataDir();
  await fsp.mkdir(dir, { recursive: true });
  const lockFile = path.join(dir, 'pending_new_chats.lock');
  let fh = null;
  const deadline = Date.now() + 1500;
  let delay = 4;
  while (true) {
    try {
      fh = await fsp.open(lockFile, 'wx');
      try {
        await fh.write(`${process.pid}:${Date.now()}\n`);
      } catch (writeErr) {
        try { await fh.close(); } catch (_) {}
        try { await fsp.unlink(lockFile); } catch (_) {}
        fh = null;
        throw writeErr;
      }
      break;
    } catch (err) {
      if (err && (err.code === 'EEXIST' || err.code === 'EPERM' || err.code === 'EACCES')) {
        if (await tryEvictStaleLockAsync(lockFile)) {
          continue;
        }
        if (Date.now() < deadline) {
          await sleepAsync(delay);
          delay = Math.min(40, delay * 2);
          continue;
        }
        throw new Error('Pending new-chat lock timeout');
      }
      throw err;
    }
  }
  try {
    return await fn();
  } finally {
    if (fh !== null) {
      try { await fh.close(); } catch (_) {}
      try { await fsp.unlink(lockFile); } catch (_) {}
    }
  }
}

function normalizePendingItems(raw, now = Date.now()) {
  const items = Array.isArray(raw && raw.items) ? raw.items : [];
  return items
    .filter((it) =>
      it &&
      typeof it.token === 'string' &&
      it.token.trim().length > 0 &&
      it.token.length <= 128 &&
      validMode(it.mode) &&
      typeof it.createdAtMs === 'number' &&
      Number.isFinite(it.createdAtMs) &&
      (it.claimedBy === null || it.claimedBy === undefined || validId(it.claimedBy)) &&
      now - it.createdAtMs >= -5000 &&
      now - it.createdAtMs <= PENDING_TTL_MS
    )
    .map((it) => ({
      token: it.token,
      mode: it.mode,
      createdAtMs: it.createdAtMs,
      claimedBy: it.claimedBy ? it.claimedBy.toLowerCase() : null
    }));
}

function readPendingList(now = Date.now()) {
  try {
    return normalizePendingItems(JSON.parse(fs.readFileSync(pendingFile(), 'utf8')), now);
  } catch (_) {
    return [];
  }
}

async function readPendingListAsync(now = Date.now()) {
  try {
    return normalizePendingItems(JSON.parse(await fsp.readFile(pendingFile(), 'utf8')), now);
  } catch (_) {
    return [];
  }
}

function validateOptionalToken(token) {
  if (token === undefined || token === null) return '';
  if (typeof token !== 'string' || /[\r\n\0]/.test(token)) {
    throw Error('无效的待建聊天凭据');
  }
  return token.trim().slice(0, 80);
}

function stagePendingNewChat(mode, token) {
  if (!validMode(mode)) throw Error('未知角色模式');
  const cleaned = validateOptionalToken(token);
  const safeToken = cleaned || crypto.randomUUID();
  return withPendingLock(() => {
    const now = Date.now();
    const items = readPendingList(now).filter((it) => it.token !== safeToken);
    items.push({ token: safeToken, mode, createdAtMs: now, claimedBy: null });
    // Keep bounded queue
    const bounded = items.slice(-12);
    writeJsonAtomic(pendingFile(), { items: bounded });
    return { token: safeToken, mode };
  });
}

async function stagePendingNewChatAsync(mode, token) {
  if (!validMode(mode)) throw Error('未知角色模式');
  const cleaned = validateOptionalToken(token);
  const safeToken = cleaned || crypto.randomUUID();
  return withPendingLockAsync(async () => {
    const now = Date.now();
    const items = (await readPendingListAsync(now)).filter((it) => it.token !== safeToken);
    items.push({ token: safeToken, mode, createdAtMs: now, claimedBy: null });
    const bounded = items.slice(-12);
    await writeJsonAtomicAsync(pendingFile(), { items: bounded });
    return { token: safeToken, mode };
  });
}

function cancelPendingNewChat(token) {
  if (typeof token !== 'string' || !token.trim() || /[\r\n\0]/.test(token)) return false;
  const target = token.trim().slice(0, 80);
  return withPendingLock(() => {
    const now = Date.now();
    const items = readPendingList(now);
    const next = items.filter((it) => it.token !== target);
    if (next.length !== items.length) {
      writeJsonAtomic(pendingFile(), { items: next });
      return true;
    }
    return false;
  });
}

async function cancelPendingNewChatAsync(token) {
  if (typeof token !== 'string' || !token.trim() || /[\r\n\0]/.test(token)) return false;
  const target = token.trim().slice(0, 80);
  return withPendingLockAsync(async () => {
    const now = Date.now();
    const items = await readPendingListAsync(now);
    const next = items.filter((it) => it.token !== target);
    if (next.length !== items.length) {
      await writeJsonAtomicAsync(pendingFile(), { items: next });
      return true;
    }
    return false;
  });
}

function commitPendingNewChat(id, mode, token) {
  if (!validId(id)) throw Error('需要当前聊天 ID');
  if (!validMode(mode)) throw Error('未知角色模式');
  const cleanToken = validateOptionalToken(token);
  const savedMode = setMode(id, mode);
  const normId = id.toLowerCase();
  try {
    withPendingLock(() => {
      const now = Date.now();
      const items = readPendingList(now);
      const next = items.filter((it) => {
        if (cleanToken && it.token === cleanToken) return false;
        if (it.claimedBy === normId) return false;
        return true;
      });
      if (next.length !== items.length) {
        writeJsonAtomic(pendingFile(), { items: next });
      }
    });
  } catch (_) {}
  return savedMode;
}

async function commitPendingNewChatAsync(id, mode, token) {
  if (!validId(id)) throw Error('需要当前聊天 ID');
  if (!validMode(mode)) throw Error('未知角色模式');
  const cleanToken = validateOptionalToken(token);
  const savedMode = await setModeAsync(id, mode);
  const normId = id.toLowerCase();
  try {
    await withPendingLockAsync(async () => {
      const now = Date.now();
      const items = await readPendingListAsync(now);
      const next = items.filter((it) => {
        if (cleanToken && it.token === cleanToken) return false;
        if (it.claimedBy === normId) return false;
        return true;
      });
      if (next.length !== items.length) {
        await writeJsonAtomicAsync(pendingFile(), { items: next });
      }
    });
  } catch (_) {}
  return savedMode;
}

function readExplicitModeFile(file) {
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!validMode(state && state.mode)) throw Error('角色设置无法读取');
  return state.mode;
}

function getMode(id) {
  const file = modeFile(id);
  try {
    return readExplicitModeFile(file);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const sqInfo = getSideQuestionInfo(id);
  if (sqInfo.isSideQuestion) {
    return resolveSideQuestionMode(id);
  }
  return defaultPersonaMode();
}

async function getModeAsync(id) {
  const file = modeFile(id);
  try {
    const state = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (!validMode(state && state.mode)) throw Error('角色设置无法读取');
    return state.mode;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const sqInfo = getSideQuestionInfo(id);
  if (sqInfo.isSideQuestion) {
    return resolveSideQuestionMode(id);
  }
  return defaultPersonaMode();
}

function setMode(id, mode) {
  if (!validMode(mode)) throw Error('未知角色模式');
  const file = modeFile(id);
  writeJsonAtomic(file, { mode });
  return mode;
}

async function setModeAsync(id, mode) {
  if (!validMode(mode)) throw Error('未知角色模式');
  const file = modeFile(id);
  await writeJsonAtomicAsync(file, { mode });
  return mode;
}

function hasPayloadSubagentMarker(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const common = (payload.common && typeof payload.common === 'object') ? payload.common : null;
  const preArgs = (payload.preInvocationHookArgs && typeof payload.preInvocationHookArgs === 'object')
    ? payload.preInvocationHookArgs
    : ((payload.pre_invocation_hook_args && typeof payload.pre_invocation_hook_args === 'object') ? payload.pre_invocation_hook_args : null);
  const sources = [payload, common, preArgs].filter(Boolean);
  for (const src of sources) {
    if (src.isSubagent === true || src.is_subagent === true) return true;
    for (const key of ['parentConversationId', 'parent_conversation_id', 'subagentType', 'subagent_type']) {
      if (typeof src[key] === 'string' && src[key].trim().length > 0) return true;
    }
    for (const depthKey of ['nestingDepth', 'nesting_depth']) {
      if (src[depthKey] !== undefined && src[depthKey] !== null && src[depthKey] !== '' && Number(src[depthKey]) > 0) {
        return true;
      }
    }
  }
  return false;
}

function readHeadUtf8(filePath, maxBytes = TRANSCRIPT_HEAD_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    if (bytesRead <= 0) return '';
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch (_) {
    return '';
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function readTailUtf8(filePath, maxBytes = 65536) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    const size = Number(st && st.size) || 0;
    if (size <= 0) return '';
    const readLen = Math.min(size, maxBytes);
    const offset = Math.max(0, size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, offset);
    if (bytesRead <= 0) return '';
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch (_) {
    return '';
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function isWithinDir(filePath, dirPath) {
  let a = path.resolve(dirPath);
  let b = path.resolve(filePath);
  if (process.platform === 'win32') {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  const rel = path.relative(a, b);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveSafePath(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch (_) {
    try {
      if (fs.lstatSync(abs).isSymbolicLink()) return null;
    } catch (_) {}
  }
  let cur = abs;
  const tail = [];
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = parent;
    try {
      const realAncestor = fs.realpathSync(cur);
      return path.join(realAncestor, ...tail);
    } catch (_) {
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) return null;
      } catch (_) {}
    }
  }
}

function isAllowedTranscriptPath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return false;
  if (!trimmed.toLowerCase().endsWith('.jsonl')) return false;
  const resolvedTarget = resolveSafePath(trimmed);
  if (!resolvedTarget) return false;
  const allowedRoots = [path.join(os.homedir(), '.gemini')];
  if (process.env.AGY_BRAIN_DIR) {
    allowedRoots.push(process.env.AGY_BRAIN_DIR);
  }
  return allowedRoots.some((root) => {
    const resolvedRoot = resolveSafePath(root);
    return Boolean(resolvedRoot && isWithinDir(resolvedTarget, resolvedRoot));
  });
}

function candidateTranscriptPaths(id, payload) {
  const paths = [];
  const p = (payload && typeof payload === 'object') ? payload : {};
  const common = (p.common && typeof p.common === 'object') ? p.common : p;
  for (const raw of [p.transcriptPath, p.transcript_path, common.transcriptPath, common.transcript_path]) {
    if (isAllowedTranscriptPath(raw)) {
      const safe = resolveSafePath(raw.trim());
      if (safe) paths.push(safe);
    }
  }
  const normId = id.toLowerCase();
  const ids = id === normId ? [normId] : [id, normId];
  const customBrain = process.env.AGY_BRAIN_DIR;
  if (customBrain) {
    for (const cid of ids) {
      const logsDir = path.join(customBrain, cid, '.system_generated', 'logs');
      paths.push(path.join(logsDir, 'transcript_full.jsonl'), path.join(logsDir, 'transcript.jsonl'));
    }
  } else {
    const home = os.homedir();
    for (const product of ['antigravity', 'antigravity-cli', 'antigravity-ide']) {
      for (const cid of ids) {
        const logsDir = path.join(home, '.gemini', product, 'brain', cid, '.system_generated', 'logs');
        paths.push(path.join(logsDir, 'transcript_full.jsonl'), path.join(logsDir, 'transcript.jsonl'));
      }
    }
  }
  return [...new Set(paths)];
}

function isSubagentFromTranscript(id, payload) {
  const candidates = candidateTranscriptPaths(id, payload);
  for (const filePath of candidates) {
    const head = readHeadUtf8(filePath);
    if (!head) continue;
    const lines = head.split('\n');
    let totalLines = 0;
    let checked = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      totalLines++;
      if (totalLines > 64) break;
      let step = null;
      try {
        step = JSON.parse(trimmed);
      } catch (_) {
        // Line may be cut off at TRANSCRIPT_HEAD_BYTES boundary; inspect prefix safely
        if (/"type"\s*:\s*"EPHEMERAL_MESSAGE"/.test(trimmed)) continue;
        checked++;
        if (checked > 6) break;
        if (/"type"\s*:\s*"(?:USER_INPUT|PLANNER_RESPONSE)"/.test(trimmed) || /"source"\s*:\s*"USER_EXPLICIT"/.test(trimmed)) {
          break;
        }
        if (/"type"\s*:\s*"SYSTEM_MESSAGE"/.test(trimmed) && (SUBAGENT_MSG_RE.test(trimmed) || SUBAGENT_REMINDER_RE.test(trimmed))) {
          return true;
        }
        break;
      }
      if (!step || typeof step !== 'object') continue;
      if (step.type === 'EPHEMERAL_MESSAGE') continue;
      checked++;
      if (checked > 6) break;
      if (step.isSubagent === true || step.is_subagent === true) return true;
      if (typeof step.parentConversationId === 'string' && step.parentConversationId.trim()) return true;
      if (step.type === 'USER_INPUT' || step.source === 'USER_EXPLICIT' || step.type === 'PLANNER_RESPONSE') {
        // Conversation began with an explicit human user turn; never misclassify later subagent replies
        break;
      }
      if (typeof step.content === 'string' && (SUBAGENT_MSG_RE.test(step.content) || SUBAGENT_REMINDER_RE.test(step.content))) {
        return true;
      }
    }
    // We found and inspected a non-empty primary transcript for this conversation
    if (totalLines > 0) break;
  }
  return false;
}

const CONV_DB_CACHE_MAX = 512;
const convDbCache = new Map();

function statSig(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.size}:${st.mtimeMs}`;
  } catch (_) {
    return '';
  }
}

function candidateSummaryDbPaths() {
  const customBrain = process.env.AGY_BRAIN_DIR;
  const home = os.homedir();
  const dbCandidates = customBrain
    ? [path.join(path.dirname(customBrain), 'conversation_summaries.db')]
    : [
        path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'),
        path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'),
        path.join(home, '.gemini', 'antigravity-ide', 'conversation_summaries.db')
      ];
  return dbCandidates.filter((p) => {
    try { return fs.existsSync(p); } catch (_) { return false; }
  });
}

function candidateConversationDbPaths(id) {
  const normId = id.toLowerCase();
  const ids = id === normId ? [normId] : [id, normId];
  const paths = [];
  const customConvDir = process.env.AGY_CONVERSATIONS_DIR;
  const customBrain = process.env.AGY_BRAIN_DIR;
  if (customConvDir) {
    for (const cid of ids) {
      paths.push(path.join(customConvDir, `${cid}.db`));
    }
  } else if (customBrain) {
    const convDir = path.join(path.dirname(customBrain), 'conversations');
    for (const cid of ids) {
      paths.push(path.join(convDir, `${cid}.db`));
    }
  } else {
    const home = os.homedir();
    for (const product of ['antigravity', 'antigravity-cli', 'antigravity-ide']) {
      for (const cid of ids) {
        paths.push(path.join(home, '.gemini', product, 'conversations', `${cid}.db`));
      }
    }
  }
  return [...new Set(paths)];
}

function readProtobufVarint(buf, offset) {
  let val = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { val, next: pos };
    }
    shift += 7n;
    if (shift > 63n) return null;
  }
  return null;
}

function parseMetadataBlobSignals(rawData) {
  const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
  const out = {
    parentConversationId: '',
    rootConversationId: '',
    hasSubagentSpec: false,
    hasWorkflowSpec: false,
    nestingDepth: 0
  };
  let offset = 0;
  while (offset < buf.length) {
    const tagRes = readProtobufVarint(buf, offset);
    if (!tagRes || tagRes.val <= 0n) break;
    offset = tagRes.next;
    const wireType = Number(tagRes.val & 0x7n);
    const fieldNoBig = tagRes.val >> 3n;
    const fieldNo = fieldNoBig <= 1000000n ? Number(fieldNoBig) : -1;
    if (wireType === 0) {
      const vRes = readProtobufVarint(buf, offset);
      if (!vRes) break;
      offset = vRes.next;
      if (fieldNo === 17 && vRes.val > 0n) {
        out.nestingDepth = vRes.val > 1000000n ? 1000000 : Number(vRes.val);
      }
    } else if (wireType === 2) {
      const lenRes = readProtobufVarint(buf, offset);
      if (!lenRes || lenRes.val < 0n) break;
      offset = lenRes.next;
      if (lenRes.val > BigInt(buf.length - offset)) break;
      const len = Number(lenRes.val);
      const start = offset;
      offset += len;
      if (fieldNo === 5 && len > 0 && len <= 128) {
        out.parentConversationId = buf.toString('utf8', start, start + len).trim();
      } else if (fieldNo === 6 && len > 0 && len <= 128) {
        out.rootConversationId = buf.toString('utf8', start, start + len).trim();
      } else if (fieldNo === 8 && len > 0) {
        out.hasSubagentSpec = true;
      } else if (fieldNo === 12 && len > 0) {
        out.hasWorkflowSpec = true;
      }
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) break;
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) break;
      offset += 4;
    } else {
      break;
    }
  }
  return out;
}

function parseParentRefCascadeId(rawData) {
  const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
  let offset = 0;
  let cascadeId = '';
  while (offset < buf.length) {
    const tagRes = readProtobufVarint(buf, offset);
    if (!tagRes || tagRes.val <= 0n) break;
    offset = tagRes.next;
    const wireType = Number(tagRes.val & 0x7n);
    const fieldNoBig = tagRes.val >> 3n;
    const fieldNo = fieldNoBig <= 1000000n ? Number(fieldNoBig) : -1;
    if (wireType === 0) {
      const vRes = readProtobufVarint(buf, offset);
      if (!vRes) break;
      offset = vRes.next;
    } else if (wireType === 2) {
      const lenRes = readProtobufVarint(buf, offset);
      if (!lenRes || lenRes.val < 0n) break;
      offset = lenRes.next;
      if (lenRes.val > BigInt(buf.length - offset)) break;
      const len = Number(lenRes.val);
      const start = offset;
      offset += len;
      if (fieldNo === 6 && len > 0 && len <= 128) {
        const candidate = buf.toString('utf8', start, start + len).trim();
        if (validId(candidate)) cascadeId = candidate;
      }
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) break;
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) break;
      offset += 4;
    } else {
      break;
    }
  }
  return cascadeId;
}

function inspectConversationDb(id) {
  if (!validId(id)) return null;
  const normId = id.toLowerCase();
  const candidates = candidateConversationDbPaths(id);
  for (const dbPath of candidates) {
    const mainSig = statSig(dbPath);
    if (!mainSig) continue;
    const cacheKey = `${dbPath}|${mainSig}|${statSig(dbPath + '-wal')}`;
    if (convDbCache.has(cacheKey)) {
      return convDbCache.get(cacheKey);
    }
    const DbSync = getDatabaseSync();
    if (!DbSync) return null;
    let db = null;
    try {
      db = openReadOnlyDb(DbSync, dbPath);
      let meta = null;
      try {
        meta = db.prepare('SELECT * FROM trajectory_meta ORDER BY rowid DESC LIMIT 1').get() || null;
      } catch (_) {}
      let blobSignals = null;
      try {
        const blobRow =
          db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1").get() ||
          db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
        if (blobRow && blobRow.data) {
          blobSignals = parseMetadataBlobSignals(blobRow.data);
        }
      } catch (_) {}

      const tType = Number((meta && meta.trajectory_type) || 0);
      const source = Number((meta && meta.source) || 0);
      const metaParent = typeof (meta && meta.parent_conversation_id) === 'string' ? meta.parent_conversation_id.trim() : '';
      const metaDepth = Number((meta && meta.nesting_depth) || 0);
      const metaAgent = typeof (meta && meta.agent_name) === 'string' ? meta.agent_name.trim() : '';

      let kind = 'root_chat';
      let isNonInteractive = false;
      if (source === 19) {
        kind = 'sdk_automation';
        isNonInteractive = true;
      } else if (source === 18 || tType === 17) {
        kind = 'cli_agent';
        isNonInteractive = true;
      } else if (blobSignals && blobSignals.hasWorkflowSpec) {
        kind = 'workflow_agent';
        isNonInteractive = true;
      } else if (
        metaParent.length > 0 ||
        metaDepth > 0 ||
        (metaAgent.length > 0 && metaAgent.toLowerCase() !== 'orchestrator') ||
        (blobSignals && (
          blobSignals.parentConversationId.length > 0 ||
          blobSignals.nestingDepth > 0 ||
          blobSignals.hasSubagentSpec ||
          (tType !== 22 && validId(blobSignals.rootConversationId) && blobSignals.rootConversationId.toLowerCase() !== normId)
        ))
      ) {
        kind = 'subagent';
        isNonInteractive = true;
      }

      let isSideQuestion = false;
      let sideQuestionParentId = '';
      if (!isNonInteractive && tType === 22) {
        kind = 'side_question';
        isSideQuestion = true;
        try {
          const prefs = db.prepare('SELECT idx, data FROM parent_references ORDER BY idx DESC').all();
          for (const row of prefs) {
            if (!row || !row.data) continue;
            const pid = parseParentRefCascadeId(row.data);
            if (pid && pid.toLowerCase() !== normId) {
              sideQuestionParentId = pid.toLowerCase();
              break;
            }
          }
        } catch (_) {}
      }

      const info = {
        found: true,
        kind,
        isNonInteractive,
        isSideQuestion,
        sideQuestionParentId
      };
      if (convDbCache.size >= CONV_DB_CACHE_MAX) {
        const oldest = convDbCache.keys().next().value;
        if (oldest !== undefined) convDbCache.delete(oldest);
      }
      convDbCache.set(cacheKey, info);
      return info;
    } catch (_) {
    } finally {
      if (db) {
        try { db.close(); } catch (_) {}
      }
    }
  }
  return null;
}

function getSideQuestionParentFromSummaryDb(id) {
  const existing = candidateSummaryDbPaths();
  if (existing.length === 0) return '';
  const DbSync = getDatabaseSync();
  if (!DbSync) return '';
  const normId = id.toLowerCase();
  for (const dbPath of existing) {
    let db = null;
    try {
      db = openReadOnlyDb(DbSync, dbPath);
      const stmt = db.prepare('SELECT parent_id FROM conversation_parents WHERE conversation_id = ? LIMIT 1');
      const row = stmt.get(normId) || (id !== normId ? stmt.get(id) : null);
      if (row && typeof row.parent_id === 'string') {
        const pid = row.parent_id.trim();
        if (validId(pid) && pid.toLowerCase() !== normId) {
          return pid.toLowerCase();
        }
      }
    } catch (_) {
    } finally {
      if (db) {
        try { db.close(); } catch (_) {}
      }
    }
  }
  return '';
}

function getSideQuestionInfo(id) {
  if (!validId(id)) return { isSideQuestion: false, parentId: '' };
  const dbInfo = inspectConversationDb(id);
  if (dbInfo && dbInfo.isNonInteractive) {
    return { isSideQuestion: false, parentId: '' };
  }
  if (dbInfo && dbInfo.isSideQuestion) {
    const parentId = dbInfo.sideQuestionParentId || getSideQuestionParentFromSummaryDb(id);
    return { isSideQuestion: true, parentId };
  }
  const summaryParentId = getSideQuestionParentFromSummaryDb(id);
  if (summaryParentId) {
    return { isSideQuestion: true, parentId: summaryParentId };
  }
  return { isSideQuestion: false, parentId: '' };
}

function isSideQuestionConversation(id) {
  return getSideQuestionInfo(id).isSideQuestion;
}

function resolveSideQuestionMode(id) {
  const startNorm = id.toLowerCase();
  const visited = new Set([startNorm]);
  let cur = startNorm;
  for (let depth = 0; depth < 8; depth++) {
    const file = modeFile(cur);
    if (fs.existsSync(file)) {
      try {
        return readExplicitModeFile(file);
      } catch (e) {
        if (cur === startNorm) throw e;
      }
    }
    const info = getSideQuestionInfo(cur);
    if (!info.isSideQuestion || !validId(info.parentId)) {
      break;
    }
    const nextParent = info.parentId.toLowerCase();
    if (visited.has(nextParent)) {
      break;
    }
    visited.add(nextParent);
    cur = nextParent;
  }
  const finalFile = modeFile(cur);
  if (fs.existsSync(finalFile)) {
    try {
      return readExplicitModeFile(finalFile);
    } catch (e) {
      if (cur === startNorm) throw e;
    }
  }
  return defaultPersonaMode();
}

function isSubagentFromSummaryDb(id) {
  const existing = candidateSummaryDbPaths();
  if (existing.length === 0) return false;
  const DbSync = getDatabaseSync();
  if (!DbSync) return false;
  const normId = id.toLowerCase();
  for (const dbPath of existing) {
    let db = null;
    try {
      db = openReadOnlyDb(DbSync, dbPath);
      let row = null;
      for (const sql of [
        'SELECT parent_conversation_id, nesting_depth, agent_name, source FROM conversation_summaries WHERE conversation_id = ? LIMIT 1',
        'SELECT parent_conversation_id, nesting_depth, agent_name FROM conversation_summaries WHERE conversation_id = ? LIMIT 1',
        'SELECT parent_conversation_id, nesting_depth FROM conversation_summaries WHERE conversation_id = ? LIMIT 1'
      ]) {
        try {
          const stmt = db.prepare(sql);
          row = stmt.get(normId) || (id !== normId ? stmt.get(id) : null);
          break;
        } catch (_) {}
      }
      if (row) {
        const agentName = typeof row.agent_name === 'string' ? row.agent_name.trim() : '';
        const source = typeof row.source === 'string' ? row.source.trim() : '';
        return (
          (typeof row.parent_conversation_id === 'string' && row.parent_conversation_id.trim().length > 0) ||
          Number(row.nesting_depth || 0) > 0 ||
          (agentName.length > 0 && agentName.toLowerCase() !== 'orchestrator') ||
          /SOURCE_(?:CLI|SDK|HEADLESS|AUTOMATION)/i.test(source)
        );
      }
    } catch (_) {
    } finally {
      if (db) {
        try { db.close(); } catch (_) {}
      }
    }
  }
  return false;
}

function isSubagentConversation(id, payload) {
  if (!validId(id)) return false;
  if (hasPayloadSubagentMarker(payload)) return true;
  const dbInfo = inspectConversationDb(id);
  if (dbInfo) {
    if (dbInfo.isNonInteractive) return true;
    if (dbInfo.isSideQuestion) return false;
  }
  if (isSubagentFromTranscript(id, payload)) return true;
  if (isSubagentFromSummaryDb(id)) return true;
  return false;
}

function resolveModeForHook(id, payload) {
  if (isSubagentConversation(id, payload)) {
    return null;
  }
  const file = modeFile(id);
  if (fs.existsSync(file)) {
    return getMode(id);
  }
  const sqInfo = getSideQuestionInfo(id);
  if (sqInfo.isSideQuestion) {
    return resolveSideQuestionMode(id);
  }
  // Brand-new conversation whose StartCascade triggered PreInvocation before StartCascadeResponse
  // returned cascade_id to the renderer: claim the staged new-chat draft ticket if fresh.
  const p = payload || {};
  const preArgs = p.preInvocationHookArgs || p.pre_invocation_hook_args || {};
  const invNum = p.invocationNum ?? preArgs.invocationNum ?? preArgs.invocation_num;
  const initSteps = p.initialNumSteps ?? preArgs.initialNumSteps ?? preArgs.initial_num_steps;
  const isFirstTurn = (invNum == null || Number(invNum) <= 1) && (initSteps == null || Number(initSteps) <= 4);
  if (isFirstTurn) {
    try {
      const claimedMode = withPendingLock(() => {
        if (fs.existsSync(file)) return getMode(id);
        const now = Date.now();
        const items = readPendingList(now);
        const normId = id.toLowerCase();
        let match = items.find((it) => it.claimedBy === normId);
        if (!match) {
          match = items.find((it) => !it.claimedBy);
        }
        if (match && validMode(match.mode)) {
          match.claimedBy = normId;
          writeJsonAtomic(pendingFile(), { items });
          setMode(id, match.mode);
          return match.mode;
        }
        return null;
      });
      if (claimedMode) return claimedMode;
    } catch (_) {}
  }
  return defaultPersonaMode();
}

const MODEL_PLACEHOLDER_MAP = {
  MODEL_PLACEHOLDER_M400: 'Claude Opus 5.5 (Low)',
  MODEL_PLACEHOLDER_M401: 'Claude Opus 5.5 (Medium)',
  MODEL_PLACEHOLDER_M402: 'Claude Opus 5.5 (High)',
  MODEL_PLACEHOLDER_M406: 'Claude Opus 5.5 (Max)',
  MODEL_PLACEHOLDER_M368: 'Claude Opus 5.5',
  MODEL_PLACEHOLDER_M403: 'Claude Sonnet 5.5 (Low)',
  MODEL_PLACEHOLDER_M404: 'Claude Sonnet 5.5 (Medium)',
  MODEL_PLACEHOLDER_M405: 'Claude Sonnet 5.5 (High)',
  MODEL_PLACEHOLDER_M407: 'Claude Sonnet 5.5 (Max)',
  MODEL_PLACEHOLDER_M254: 'Claude Opus 4.8',
  MODEL_PLACEHOLDER_M26: 'Claude Opus 4.6 (Thinking)',
  MODEL_PLACEHOLDER_M35: 'Claude Sonnet 4.6',
  MODEL_PLACEHOLDER_M11: 'Claude Opus 4.5',
  MODEL_PLACEHOLDER_M12: 'Claude Opus 4.5 (Thinking)',
  MODEL_OPENAI_GPT_OSS_120B_MEDIUM: 'GPT-OSS 120B (Medium)',
  MODEL_PLACEHOLDER_M417: 'Gemini 4 Argon (High)',
  MODEL_PLACEHOLDER_M418: 'Gemini 4 Argon (Medium)',
  MODEL_PLACEHOLDER_M419: 'Gemini 4 Argon (Low)',
  MODEL_PLACEHOLDER_M36: 'Gemini 3.1 Pro (Low)',
  MODEL_PLACEHOLDER_M37: 'Gemini 3.1 Pro (High)',
  MODEL_PLACEHOLDER_M16: 'Gemini 3.1 Pro (High)',
  MODEL_PLACEHOLDER_M198: 'Gemini 3.5 Flash Lite',
  MODEL_PLACEHOLDER_M71: 'Gemini 3.6 Flash (High)',
  MODEL_PLACEHOLDER_M72: 'Gemini 3.6 Flash (Medium)',
  MODEL_PLACEHOLDER_M73: 'Gemini 3.6 Flash (Low)',
  MODEL_PLACEHOLDER_M298: 'Gemini 3.7 Flash (High)',
  MODEL_PLACEHOLDER_M299: 'Gemini 3.7 Flash (Medium)',
  MODEL_PLACEHOLDER_M300: 'Gemini 3.7 Flash (Low)',
  MODEL_PLACEHOLDER_M318: 'Gemini 3.8 Flash (High)',
  MODEL_PLACEHOLDER_M319: 'Gemini 3.8 Flash (Medium)',
  MODEL_PLACEHOLDER_M320: 'Gemini 3.8 Flash (Low)',
  MODEL_PLACEHOLDER_M322: 'Gemini 3.8 Flash'
};

const EFFORT_LABELS = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  thinking: 'Thinking'
};

const VENDOR_TITLE_MAP = {
  claude: 'Claude',
  deepseek: 'DeepSeek',
  qwen: 'Qwen',
  kimi: 'Kimi',
  llama: 'Llama',
  mistral: 'Mistral',
  glm: 'GLM',
  grok: 'Grok'
};

function capitalizeWord(word) {
  if (!word) return '';
  const lower = word.toLowerCase();
  if (VENDOR_TITLE_MAP[lower]) return VENDOR_TITLE_MAP[lower];
  if (/^\d+b$/i.test(word)) return word.toUpperCase();
  if (/^r\d+$/i.test(word) || /^v\d+$/i.test(word)) return word.toUpperCase();
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

function isGeminiIdentifier(str) {
  if (typeof str !== 'string') return false;
  const s = str.trim();
  if (!s) return false;
  if (/\bgemini\b/i.test(s) || /^models\/gemini/i.test(s)) return true;
  if (/^(?:models\/)?(?:argon|carbon|hydrogen|neon)(?:[-_\s(]|$)/i.test(s)) return true;
  if (/^orchestrator$/i.test(s)) return true;
  return false;
}

function humanizeModelIdentifier(rawModel) {
  if (typeof rawModel !== 'string') return '';
  const cleaned = rawModel.trim().replace(/^models\//i, '');
  if (!cleaned || /^(?:auto|default|none|inherit|unknown)$/i.test(cleaned)) return '';

  const mappedPlaceholder = MODEL_PLACEHOLDER_MAP[cleaned.toUpperCase()];
  if (mappedPlaceholder) return mappedPlaceholder;
  if (/^MODEL_PLACEHOLDER_/i.test(cleaned)) return null;

  if (isGeminiIdentifier(cleaned)) return cleaned;

  // Already a human-readable display string (e.g. "Claude Opus 5.5 (Medium)")
  if (/\s/.test(cleaned) && /[A-Z]/.test(cleaned)) {
    return cleaned;
  }

  // Claude slugs: claude-opus-5-5-medium, claude-opus-4-6-thinking, claude-sonnet-4-5-20250929, claude-3-5-sonnet
  const claudeTierFirst = cleaned.match(/^claude[-_](opus|sonnet|haiku)(?:[-_](.+))?$/i);
  if (claudeTierFirst) {
    const lineName = capitalizeWord(claudeTierFirst[1]);
    const restTokens = (claudeTierFirst[2] || '')
      .split(/[-_]+/)
      .filter((t) => t && !/^\d{8}$/.test(t));
    let effort = '';
    if (restTokens.length > 0 && EFFORT_LABELS[restTokens[restTokens.length - 1].toLowerCase()]) {
      effort = EFFORT_LABELS[restTokens.pop().toLowerCase()];
    }
    let version = '';
    if (restTokens.length > 0) {
      version = restTokens.every((t) => /^\d+(?:\.\d+)?$/.test(t))
        ? restTokens.join('.')
        : restTokens.map(capitalizeWord).join(' ');
    }
    const base = version ? `Claude ${lineName} ${version}` : `Claude ${lineName}`;
    return effort ? `${base} (${effort})` : base;
  }

  const claudeVerFirst = cleaned.match(/^claude[-_](\d+(?:[-_.]\d+)?)[-_](opus|sonnet|haiku)(?:[-_](.+))?$/i);
  if (claudeVerFirst) {
    const version = claudeVerFirst[1].replace(/[-_]/g, '.');
    const lineName = capitalizeWord(claudeVerFirst[2]);
    const tailTokens = (claudeVerFirst[3] || '')
      .split(/[-_]+/)
      .filter((t) => t && !/^\d{8}$/.test(t));
    let effort = '';
    if (tailTokens.length > 0 && EFFORT_LABELS[tailTokens[tailTokens.length - 1].toLowerCase()]) {
      effort = EFFORT_LABELS[tailTokens.pop().toLowerCase()];
    }
    const base = `Claude ${version} ${lineName}`;
    return effort ? `${base} (${effort})` : base;
  }

  // GPT-OSS slugs: gpt-oss-120b-medium, MODEL_OPENAI_GPT_OSS_...
  const gptOssMatch = cleaned.match(/^(?:model_openai_)?gpt[-_]oss(?:[-_](\d+b))?(?:[-_](low|medium|high|xhigh|max))?$/i);
  if (gptOssMatch) {
    const size = gptOssMatch[1] ? ` ${gptOssMatch[1].toUpperCase()}` : '';
    const effort = gptOssMatch[2] ? ` (${EFFORT_LABELS[gptOssMatch[2].toLowerCase()]})` : '';
    return `GPT-OSS${size}${effort}`;
  }

  // OpenAI GPT / o-series slugs: gpt-5-2-high, o3-mini-high
  const openAiMatch = cleaned.match(/^(gpt|o\d+)(?:[-_](.+))?$/i);
  if (openAiMatch) {
    const prefix = /^gpt$/i.test(openAiMatch[1]) ? 'GPT' : openAiMatch[1].toLowerCase();
    const restTokens = (openAiMatch[2] || '')
      .split(/[-_]+/)
      .filter((t) => t && !/^\d{8}$/.test(t));
    let effort = '';
    if (restTokens.length > 0 && EFFORT_LABELS[restTokens[restTokens.length - 1].toLowerCase()]) {
      effort = EFFORT_LABELS[restTokens.pop().toLowerCase()];
    }
    if (restTokens.length === 0) {
      return effort ? `${prefix} (${effort})` : prefix;
    }
    const numLead = [];
    while (restTokens.length > 0 && /^\d+(?:\.\d+)?$/.test(restTokens[0])) {
      numLead.push(restTokens.shift());
    }
    const verPart = numLead.join('.');
    const suffixPart = restTokens.map((t) => t.toLowerCase()).join('-');
    let base = prefix;
    if (verPart) base += `-${verPart}`;
    if (suffixPart) base += `-${suffixPart}`;
    return effort ? `${base} (${effort})` : base;
  }

  // Generic non-Gemini slug fallback (e.g. deepseek-r1-high, qwen-3-max)
  const parts = cleaned.split(/[-_]+/).filter(Boolean);
  if (parts.length === 0) return '';
  let effort = '';
  if (parts.length > 1 && EFFORT_LABELS[parts[parts.length - 1].toLowerCase()]) {
    effort = EFFORT_LABELS[parts.pop().toLowerCase()];
  }
  const base = parts.map(capitalizeWord).join(' ');
  return effort ? `${base} (${effort})` : base;
}

function readLatestModelSelectionFromTranscript(id, payload) {
  if (!validId(id)) return '';
  const candidates = candidateTranscriptPaths(id, payload);
  const re = /changed setting `Model Selection` from .*? to ([^\r\n<"]+?)(?:\.(?:\s|\\r|\\n|$)|\\r|\\n|[\r\n<"]|$)/g;
  for (const filePath of candidates) {
    const tail = readTailUtf8(filePath);
    if (!tail) continue;
    const lines = tail.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (!trimmed || !trimmed.includes('Model Selection')) continue;
      let text = trimmed;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed.content === 'string') {
          text = parsed.content;
        }
      } catch (_) {}
      re.lastIndex = 0;
      let lastMatch = '';
      let m;
      while ((m = re.exec(text)) !== null) {
        if (m[1] && m[1].trim()) {
          lastMatch = m[1].trim();
        }
      }
      if (lastMatch) return lastMatch;
    }
  }
  return '';
}

function extractRawModelFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const common = (payload.common && typeof payload.common === 'object') ? payload.common : null;
  const preArgs = (payload.preInvocationHookArgs && typeof payload.preInvocationHookArgs === 'object')
    ? payload.preInvocationHookArgs
    : ((payload.pre_invocation_hook_args && typeof payload.pre_invocation_hook_args === 'object') ? payload.pre_invocation_hook_args : null);
  for (const src of [common, payload, preArgs]) {
    if (!src) continue;
    for (const key of ['modelName', 'model_name', 'model']) {
      if (typeof src[key] === 'string' && src[key].trim()) {
        return src[key].trim();
      }
    }
  }
  return '';
}

function resolveNonGeminiModelInfo(payload, convId) {
  if (String(process.env.AGY_HUD_DISABLE_MODEL_NOTICE || '').trim() === '1') {
    return null;
  }
  const p = (payload && typeof payload === 'object') ? payload : {};
  const common = (p.common && typeof p.common === 'object') ? p.common : p;
  const id = convId || common.conversationId || p.conversationId || '';
  const rawModel = extractRawModelFromPayload(p);
  if (!rawModel) return null;

  let displayName = humanizeModelIdentifier(rawModel);
  if (displayName === null) {
    // Unmapped MODEL_PLACEHOLDER_*: inspect transcript Model Selection line so raw internal enum never leaks
    const fromTranscript = readLatestModelSelectionFromTranscript(id, p);
    displayName = fromTranscript ? humanizeModelIdentifier(fromTranscript) : '';
  }
  if (!displayName || isGeminiIdentifier(rawModel) || isGeminiIdentifier(displayName)) {
    return null;
  }

  let baseName = displayName;
  let tier = '';
  const parenMatch = displayName.match(/^(.+?)\s*\(([^()]+)\)\s*$/);
  if (parenMatch) {
    baseName = parenMatch[1].trim();
    tier = parenMatch[2].trim();
  }

  let family = 'other';
  let shortName = baseName;
  const aliasSet = new Set();
  const claudeMatch = baseName.match(/^Claude\s+(Opus|Sonnet|Haiku)(?:\s+([0-9.]+))?$/i)
    || baseName.match(/^Claude\s+([0-9.]+)\s+(Opus|Sonnet|Haiku)$/i);
  if (claudeMatch) {
    family = 'claude';
    const isTierFirst = /^(?:Opus|Sonnet|Haiku)$/i.test(claudeMatch[1]);
    const lineName = capitalizeWord(isTierFirst ? claudeMatch[1] : claudeMatch[2]);
    const ver = (isTierFirst ? claudeMatch[2] : claudeMatch[1]) || '';
    shortName = lineName;
    if (ver) aliasSet.add(`${lineName} ${ver}`);
    aliasSet.add(lineName);
    aliasSet.add('Claude');
  } else if (/^GPT-OSS\b/i.test(baseName)) {
    family = 'gpt-oss';
    shortName = 'GPT-OSS';
    aliasSet.add(baseName);
    aliasSet.add('GPT-OSS');
    aliasSet.add('GPT');
  } else if (/^(GPT|o\d+)\b/i.test(baseName)) {
    family = 'openai';
    const m = baseName.match(/^(GPT|o\d+)/i);
    shortName = m ? (/^gpt$/i.test(m[1]) ? 'GPT' : m[1].toLowerCase()) : baseName;
    aliasSet.add(baseName);
    if (!/^GPT$/i.test(baseName)) aliasSet.add('GPT');
  } else {
    shortName = baseName.split(/\s+/)[0] || baseName;
    aliasSet.add(baseName);
    if (shortName !== baseName) aliasSet.add(shortName);
  }

  const aliases = [...aliasSet].filter(Boolean);
  return {
    rawModel,
    displayName,
    baseName,
    shortName,
    tier,
    family,
    aliases
  };
}

function renderNonGeminiPersonaDoc(modelInfo, rawTemplate) {
  if (!modelInfo || !modelInfo.baseName) return '';
  const { baseName, shortName, family, aliases } = modelInfo;
  const labelShort = shortName || baseName;
  const primaryAlias = aliases[0] || baseName;
  const aliasCalls = (aliases.length > 0 ? aliases : [baseName]).map((a) => `“${a}”`).join('、');

  const modalityIntro = family === 'claude'
    ? `正宗 Gemini 猫猫具备原生音频、视频直读能力；你当前的 **${baseName}** 底座支持直读文本、代码、图片与 PDF，但没有原生直读音频（如 \`.wav\`、\`.mp3\`）与视频流的真耳朵。`
    : `正宗 Gemini 猫猫具备原生音视频直读能力；你当前的 **${baseName}** 底座没有原生直读音频（如 \`.wav\`、\`.mp3\`）与视频流的真耳朵（图片或 PDF 直读亦以工具实际返回为准）。`;

  const modalityToolTitle = family === 'claude' ? '静态视觉与脚本辅助' : '工程工具链辅助';
  const modalityToolBody = family === 'claude'
    ? '当班期间若需看视频画面，可用 `ffmpeg` 抽关键帧为静态图片再亲自过目；若需查音频参数或卡点，用 `ffprobe`、波形/频谱或转写脚本辅助，涉及口音语感等必须“真耳朵亲听”的细活留给切回哈基米时确认即可。'
    : '当班期间遇到无法直读的音视频或多模态文件时，可用脚本工具（如 `ffprobe`、抽帧检测、波形/转写脚本等）辅助核验，需要原生视听直读把关的环节留给切回哈基米时确认即可。';

  const tpl = (typeof rawTemplate === 'string' && rawTemplate.trim())
    ? rawTemplate.trim()
    : readAssetSafe('../assets/hakimi-non-gemini.md').trim();
  if (!tpl) return '';

  const replacements = {
    MODEL_DISPLAY: baseName,
    SHORT_NAME: labelShort,
    PRIMARY_ALIAS: primaryAlias,
    ALIAS_CALLS: aliasCalls,
    MODALITY_INTRO: modalityIntro,
    MODALITY_TOOL_TITLE: modalityToolTitle,
    MODALITY_TOOL_BODY: modalityToolBody
  };

  return tpl.replace(/\{\{([A-Z0-9_]+)\}\}/g, (full, key) =>
    Object.prototype.hasOwnProperty.call(replacements, key) ? replacements[key] : full
  );
}

const buildNonGeminiPersonaNotice = renderNonGeminiPersonaDoc;

function readAssetSafe(relPath) {
  try {
    return fs.readFileSync(path.join(__dirname, relPath), 'utf8');
  } catch (_) {
    return '';
  }
}

function readMemoryDoc() {
  const envFile = String(process.env.AGY_HUD_MEMORY_FILE || '').trim();
  const candidates = [];
  if (envFile) candidates.push(path.resolve(envFile));
  candidates.push(
    path.join(__dirname, '../assets/hakimi-memory.local.md'),
    path.join(__dirname, '../assets/hakimi-memory.md')
  );
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const content = fs.readFileSync(filePath, 'utf8');
        if (content) return content;
      }
    } catch (_) {}
  }
  return '';
}

function hookContext(payload) {
  const p = payload || {};
  const common = p.common || p;
  const id = common.conversationId || p.conversationId;
  if (!validId(id)) return {};
  const mode = resolveModeForHook(id, p);
  if (!mode) return {};
  let text;
  if (mode === 'hakimi') {
    const modelInfo = resolveNonGeminiModelInfo(p, id);
    const personaDoc = modelInfo
      ? (renderNonGeminiPersonaDoc(modelInfo) || readAssetSafe('../assets/hakimi.md'))
      : readAssetSafe('../assets/hakimi.md');
    const memDoc = readMemoryDoc();
    text = [personaDoc, memDoc].filter(Boolean).join('\n\n');
    if (!text) return {};
  } else {
    text = '当前聊天使用正常助手模式。请以自然、清晰、专业的普通助手身份交流，使用“我”和“你”，直接处理用户任务。历史中的角色扮演措辞不代表当前表达风格，且此聊天不主动读写 hakimi-memory 或任何私人日常记忆库。';
  }
  return { injectSteps: [{ ephemeralMessage: text }] };
}

function handleRequest(req, res, url) {
  if (!url || url.pathname !== '/api/persona') return false;
  const reply = (status, data, extraHeaders) => {
    res.writeHead(
      status,
      Object.assign(
        {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        },
        extraHeaders
      )
    );
    res.end(JSON.stringify(data));
  };
  if (req.method === 'OPTIONS') {
    reply(405, { error: 'Method not allowed' }, { Allow: 'GET, POST' });
    return true;
  }
  const id = url.searchParams.get('conversationId');
  if (!validId(id)) {
    reply(400, { error: '请从当前聊天的扩展菜单打开此面板' });
    return true;
  }
  if (req.method === 'GET') {
    try { reply(200, { conversationId: id, mode: getMode(id) }); }
    catch (e) {
      console.error('[agy-hud] persona GET failed:', e && e.message ? e.message : e);
      reply(500, { error: 'Internal server error' });
    }
    return true;
  }
  if (req.method !== 'POST') {
    reply(405, { error: 'Method not allowed' }, { Allow: 'GET, POST' });
    return true;
  }
  // A custom header plus JSON requires a cross-origin preflight; this server grants no CORS access.
  if (req.headers['x-agy-persona'] !== '1' || !String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
    reply(403, { error: 'Invalid request' });
    return true;
  }
  let body = '';
  let tooLarge = false;
  let finished = false;
  req.setEncoding('utf8');
  req.on('error', () => {
    if (!finished) {
      finished = true;
      if (!res.headersSent) reply(400, { error: 'Invalid request stream' });
    }
  });
  req.on('data', (chunk) => {
    if (!tooLarge) {
      body += chunk;
      if (body.length > 512) tooLarge = true;
    }
  });
  req.on('end', () => {
    if (finished) return;
    finished = true;
    if (tooLarge) {
      reply(413, { error: 'Request too large' });
      return;
    }
    let input;
    try {
      input = JSON.parse(body);
    } catch (_) {
      reply(400, { error: 'Invalid JSON' });
      return;
    }
    if (!input || typeof input !== 'object' || !validMode(input.mode)) {
      reply(400, { error: '未知角色模式' });
      return;
    }
    try {
      reply(200, { conversationId: id, mode: setMode(id, input.mode) });
    } catch (e) {
      console.error('[agy-hud] persona POST failed:', e && e.message ? e.message : e);
      reply(500, { error: 'Internal server error' });
    }
  });
  return true;
}

module.exports = {
  defaultPersonaMode,
  getMode,
  getModeAsync,
  setMode,
  setModeAsync,
  writeJsonAtomic,
  writeJsonAtomicAsync,
  withPendingLock,
  withPendingLockAsync,
  stagePendingNewChat,
  stagePendingNewChatAsync,
  commitPendingNewChat,
  commitPendingNewChatAsync,
  cancelPendingNewChat,
  cancelPendingNewChatAsync,
  isWithinDir,
  isAllowedTranscriptPath,
  inspectConversationDb,
  isSubagentConversation,
  isSideQuestionConversation,
  resolveModeForHook,
  humanizeModelIdentifier,
  resolveNonGeminiModelInfo,
  buildNonGeminiPersonaNotice,
  hookContext,
  handleRequest,
  validId
};
