'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const P = require('../../asar-patcher/paths.cjs');

const root = path.resolve(__dirname, '..', '..', '..');
const plugin = path.join(root, 'packages/hud/plugin');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-mode-test-'));
process.env.AGY_HUD_DATA_DIR = temp;
const tempBrainRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-brain-default-'));
const tempBrainDefault = path.join(tempBrainRoot, 'brain');
fs.mkdirSync(tempBrainDefault, { recursive: true });
process.env.AGY_BRAIN_DIR = tempBrainDefault;
process.env.AGY_HUD_MEMORY_FILE = path.join(plugin, 'assets', 'hakimi-memory.md');
delete process.env.AGY_HUD_DEFAULT_PERSONA;

const mode = require(path.join(plugin, 'scripts/persona-mode.cjs'));
const { handleHook, pruneOldTimingFiles } = require(path.join(plugin, 'scripts/hud-hook.cjs'));

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
let server, base;

function loadJSDOM() {
  try { return require('jsdom').JSDOM; } catch (_) {}
  for (const c of [path.join(root, 'node_modules', 'jsdom'), path.join(P.CHINESE_ROOT, 'node_modules', 'jsdom')]) {
    if (fs.existsSync(c)) return require(c).JSDOM;
  }
  throw new Error('JSDOM not found');
}

before(async () => {
  server = http.createServer((req, res) => {
    if (!mode.handleRequest(req, res, new URL(req.url, 'http://localhost'))) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  assert.ok(path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep));
  fs.rmSync(temp, { recursive: true, force: true });
  assert.ok(path.resolve(tempBrainRoot).startsWith(path.resolve(os.tmpdir()) + path.sep));
  fs.rmSync(tempBrainRoot, { recursive: true, force: true });
});

test('default cat, independent chat modes, and persistence in another process', () => {
  assert.equal(mode.getMode(A), 'hakimi');
  mode.setMode(A, 'normal');
  assert.equal(mode.getMode(A), 'normal');
  assert.equal(mode.getMode(B), 'hakimi');
  const child = spawnSync(
    process.execPath,
    ['-e', `console.log(require(${JSON.stringify(path.join(plugin, 'scripts/persona-mode.cjs'))}).getMode(${JSON.stringify(A)}))`],
    { encoding: 'utf8', env: process.env }
  );
  assert.equal(child.status, 0);
  assert.equal(child.stdout.trim(), 'normal');
  mode.setMode(A, 'hakimi');
});

test('staged new-chat draft is claimed on Turn #1 PreInvocation even before StartCascadeResponse returns cascadeId', () => {
  const staged = mode.stagePendingNewChat('normal', 'tok-first-turn');
  assert.equal(staged.mode, 'normal');
  // PreInvocation fires for brand-new conversation C before commitPendingNewChat runs
  const firstTurnHook = handleHook('PreInvocation', {
    common: { conversationId: C },
    preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 1 }
  });
  assert.equal(firstTurnHook.injectSteps.length, 1);
  assert.ok(firstTurnHook.injectSteps[0].ephemeralMessage.includes('正常助手模式'));
  assert.equal(mode.getMode(C), 'normal');
  // Subsequent commitPendingNewChat cleans up the ticket idempotently
  mode.commitPendingNewChat(C, 'normal', staged.token);
  assert.equal(mode.getMode(C), 'normal');
});

test('hook changes actual context, never tool permission or another chat', () => {
  mode.setMode(A, 'normal');
  const normal = handleHook('PreInvocation', { conversationId: A });
  assert.equal(normal.injectSteps.length, 1);
  assert.ok(normal.injectSteps[0].ephemeralMessage.includes('正常助手模式'));
  assert.ok(!normal.injectSteps[0].ephemeralMessage.includes('## 哈基米'));
  assert.ok(normal.injectSteps[0].ephemeralMessage.includes('不主动读写 hakimi-memory'));
  assert.ok(!normal.injectSteps[0].ephemeralMessage.includes('sync_retain'));

  const cat = handleHook('PreInvocation', { common: { conversationId: B } });
  assert.ok(cat.injectSteps[0].ephemeralMessage.includes('## 哈基米'));
  assert.ok(cat.injectSteps[0].ephemeralMessage.includes('sync_retain'));

  for (const ev of ['PostInvocation', 'Stop', 'PreToolUse']) {
    assert.deepEqual(handleHook(ev, { conversationId: A }), {});
  }
  assert.deepEqual(mode.hookContext({}), {});
  assert.ok(!('decision' in normal));
  mode.setMode(A, 'hakimi');
});

test('subagent invocations via payload markers never steal staged tickets or inject hakimi-memory', () => {
  const SUB_1 = '44444444-4444-4444-8444-444444444444';
  const SUB_2 = '55555555-5555-4555-8555-555555555555';
  const SUB_3 = '66666666-6666-4666-8666-666666666666';
  const USER_CHAT = '77777777-7777-4777-8777-777777777777';

  const staged = mode.stagePendingNewChat('normal', 'tok-subagent-safe-payload');

  // Various payload representations of worker subagents on Turn #1
  const res1 = handleHook('PreInvocation', {
    common: { conversationId: SUB_1, parentConversationId: A },
    preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 0 }
  });
  const res2 = handleHook('PreInvocation', {
    conversationId: SUB_2,
    parentConversationId: A,
    invocationNum: 0,
    initialNumSteps: 1
  });
  const res3 = handleHook('PreInvocation', {
    common: { conversationId: SUB_3, isSubagent: true, subagentType: 'research', nestingDepth: 1 },
    preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 1 }
  });

  assert.deepEqual(res1, {});
  assert.deepEqual(res2, {});
  assert.deepEqual(res3, {});
  for (const sid of [SUB_1, SUB_2, SUB_3]) {
    assert.equal(fs.existsSync(path.join(temp, `persona_${sid}.json`)), false);
  }

  // The user's staged ticket must still be intact for the real new user chat
  const userTurn = handleHook('PreInvocation', {
    common: { conversationId: USER_CHAT },
    preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 1 }
  });
  assert.equal(userTurn.injectSteps.length, 1);
  assert.ok(userTurn.injectSteps[0].ephemeralMessage.includes('正常助手模式'));
  assert.equal(mode.getMode(USER_CHAT), 'normal');
  mode.commitPendingNewChat(USER_CHAT, 'normal', staged.token);

  // Even if a poisoned pre-existing persona_<subagentId>.json exists on disk, subagents still return {}
  mode.setMode(SUB_1, 'normal');
  mode.setMode(SUB_2, 'hakimi');
  assert.deepEqual(
    handleHook('PreInvocation', {
      common: { conversationId: SUB_1, parentConversationId: A }
    }),
    {}
  );
  assert.deepEqual(
    handleHook('PreInvocation', {
      common: { conversationId: SUB_2, parentConversationId: A }
    }),
    {}
  );
});

test('subagent invocations identified via isolated AGY_BRAIN_DIR transcript.jsonl or summary DB never steal tickets or inject persona', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-brain-test-'));
  const tempBrain = path.join(tempRoot, 'brain');
  fs.mkdirSync(tempBrain, { recursive: true });
  const prevBrain = process.env.AGY_BRAIN_DIR;
  process.env.AGY_BRAIN_DIR = tempBrain;

  const SUB_TRANSCRIPT_DIRECT = '88888888-8888-4888-8888-888888888888';
  const SUB_TRANSCRIPT_EPHEMERAL = '99999999-9999-4999-8999-999999999999';
  const SUB_DB_TURN0 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const MAIN_QUOTING_LOG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const MAIN_DEFAULT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const MAIN_ORCHESTRATOR = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

  const writeTranscript = (cid, steps) => {
    const dir = path.join(tempBrain, cid, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'transcript.jsonl'),
      steps.map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8'
    );
  };

  try {
    // 1. Subagent transcript starting directly with SYSTEM_MESSAGE from parent sender
    writeTranscript(SUB_TRANSCRIPT_DIRECT, [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-14T18:06:12Z sender=${A} priority=MESSAGE_PRIORITY_HIGH content=Generate audit report.\n</SYSTEM_MESSAGE>`
      }
    ]);

    // 2. Subagent transcript with an earlier EPHEMERAL_MESSAGE at step 0 and SYSTEM_MESSAGE at step 1
    writeTranscript(SUB_TRANSCRIPT_EPHEMERAL, [
      {
        step_index: 0,
        source: 'SYSTEM_SDK',
        type: 'EPHEMERAL_MESSAGE',
        status: 'DONE',
        content: 'ephemeral header'
      },
      {
        step_index: 1,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-14T18:06:12Z sender=${B} priority=MESSAGE_PRIORITY_HIGH content=Build slides.\n</SYSTEM_MESSAGE>`
      }
    ]);

    // 3. Main user chat where USER_INPUT happens to quote a subagent [Message] log AND later gets a subagent reply
    writeTranscript(MAIN_QUOTING_LOG, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: `<USER_REQUEST>\nCheck this log: [Message] timestamp=2026-11-14T18:06:12Z sender=${A} and <subagent_reminder>\n</USER_REQUEST>`
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Inspecting...'
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-14T18:07:00Z sender=${SUB_TRANSCRIPT_DIRECT} content=Done.\n</SYSTEM_MESSAGE>`
      }
    ]);

    // 4. Optional Turn-0 SQLite summary DB before transcript.jsonl is flushed
    let hasSqlite = false;
    try {
      const { DatabaseSync } = require('node:sqlite');
      hasSqlite = true;
      const db = new DatabaseSync(path.join(tempRoot, 'conversation_summaries.db'));
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          agent_name TEXT,
          parent_conversation_id TEXT,
          nesting_depth INTEGER
        );
      `);
      const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)');
      ins.run(SUB_DB_TURN0, 'self', A, 1);
      ins.run(MAIN_DEFAULT, '', '', 0);
      ins.run(MAIN_ORCHESTRATOR, 'orchestrator', '', 0);
      db.close();
    } catch (_) {}

    const staged = mode.stagePendingNewChat('normal', 'tok-subagent-safe-transcript');

    // Payload has NO parentConversationId — subagent status must be detected from disk!
    assert.deepEqual(
      handleHook('PreInvocation', {
        common: { conversationId: SUB_TRANSCRIPT_DIRECT },
        preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 1 }
      }),
      {}
    );
    assert.deepEqual(
      handleHook('PreInvocation', {
        common: { conversationId: SUB_TRANSCRIPT_EPHEMERAL },
        preInvocationHookArgs: { invocationNum: 1, initialNumSteps: 2 }
      }),
      {}
    );
    if (hasSqlite) {
      assert.deepEqual(
        handleHook('PreInvocation', {
          common: { conversationId: SUB_DB_TURN0 },
          preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 0 }
        }),
        {}
      );
    }

    // None of the subagents stole the staged 'normal' ticket; MAIN_QUOTING_LOG claims it!
    const mainClaim = handleHook('PreInvocation', {
      common: { conversationId: MAIN_QUOTING_LOG },
      preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 1 }
    });
    assert.equal(mainClaim.injectSteps.length, 1);
    assert.ok(mainClaim.injectSteps[0].ephemeralMessage.includes('正常助手模式'));
    assert.equal(mode.getMode(MAIN_QUOTING_LOG), 'normal');
    mode.commitPendingNewChat(MAIN_QUOTING_LOG, 'normal', staged.token);

    // Main conversation with no transcript file and depth=0 still gets default 'hakimi'
    const mainCat = handleHook('PreInvocation', { common: { conversationId: MAIN_DEFAULT } });
    assert.equal(mainCat.injectSteps.length, 1);
    assert.ok(mainCat.injectSteps[0].ephemeralMessage.includes('## 哈基米'));
    assert.ok(mainCat.injectSteps[0].ephemeralMessage.includes('sync_retain'));

    // Top-level custom agent chat (e.g. Orchestrator (Carbon): agent_name='orchestrator', parent='', depth=0) is NOT a subagent!
    const orchCat = handleHook('PreInvocation', {
      common: { conversationId: MAIN_ORCHESTRATOR, agentName: 'orchestrator' },
      preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 1 }
    });
    assert.equal(orchCat.injectSteps.length, 1);
    assert.ok(orchCat.injectSteps[0].ephemeralMessage.includes('## 哈基米'));
  } finally {
    if (prevBrain === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrain;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('pruneOldTimingFiles cleans stale .tmp-<pid>-<uuid> files >60s old while preserving fresh .tmp and persona files', () => {
  const pruneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-prune-test-'));
  try {
    const stalePersonaTmp = path.join(pruneDir, `persona_${A}.json.tmp-4321-a1b2c3d4-e5f6-4789-8012-3456789abcde`);
    const stalePendingTmp = path.join(pruneDir, 'pending_new_chats.json.tmp-9876-ABCDEF01-2345-4678-9ABC-DEF012345678');
    const staleTimingTmp = path.join(pruneDir, `timing_${A}.jsonl.tmp-4321`);
    const staleLock = path.join(pruneDir, 'pending_new_chats.lock');
    const freshPersonaTmp = path.join(pruneDir, `persona_${B}.json.tmp-5555-11111111-2222-4333-8444-555555555555`);
    const realPersonaFile = path.join(pruneDir, `persona_${A}.json`);

    for (const f of [stalePersonaTmp, stalePendingTmp, staleTimingTmp, staleLock, freshPersonaTmp, realPersonaFile]) {
      fs.writeFileSync(f, '{"mode":"normal"}\n', 'utf8');
    }

    const oldDate = new Date(Date.now() - 120 * 1000);
    for (const f of [stalePersonaTmp, stalePendingTmp, staleTimingTmp, staleLock]) {
      fs.utimesSync(f, oldDate, oldDate);
    }

    const removed = pruneOldTimingFiles(pruneDir);
    assert.equal(removed, 4);
    assert.equal(fs.existsSync(stalePersonaTmp), false);
    assert.equal(fs.existsSync(stalePendingTmp), false);
    assert.equal(fs.existsSync(staleTimingTmp), false);
    assert.equal(fs.existsSync(staleLock), false);
    assert.equal(fs.existsSync(freshPersonaTmp), true);
    assert.equal(fs.existsSync(realPersonaFile), true);
  } finally {
    fs.rmSync(pruneDir, { recursive: true, force: true });
  }
});

test('invalid IDs/tokens cannot corrupt state; multi-ticket queue claims distinctly', () => {
  assert.throws(() => mode.setMode('../other', 'normal'));
  assert.throws(() => mode.setMode(A, 'other'));
  assert.throws(() => mode.stagePendingNewChat('other', 'tok'));
  assert.throws(() => mode.stagePendingNewChat('normal', 12345));
  assert.throws(() => mode.stagePendingNewChat('normal', 'bad\ntoken'));
  assert.throws(() => mode.commitPendingNewChat(A, 'normal', { bad: true }));
  assert.equal(mode.cancelPendingNewChat(''), false);
  assert.equal(mode.cancelPendingNewChat('bad\0tok'), false);

  fs.writeFileSync(path.join(temp, 'persona_' + A + '.json'), 'broken');
  assert.throws(() => mode.getMode(A));
  mode.setMode(A, 'hakimi');

  // Two distinct queued tickets are claimed one-by-one without colliding
  const D1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const D2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const t1 = mode.stagePendingNewChat('normal', 'tok-q1');
  const t2 = mode.stagePendingNewChat('hakimi', 'tok-q2');
  const h1 = handleHook('PreInvocation', { common: { conversationId: D1 }, preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 1 } });
  const h2 = handleHook('PreInvocation', { common: { conversationId: D2 }, preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 1 } });
  assert.ok(h1.injectSteps[0].ephemeralMessage.includes('正常助手模式'));
  assert.ok(h2.injectSteps[0].ephemeralMessage.includes('## 哈基米'));
  mode.commitPendingNewChat(D1, 'normal', t1.token);
  mode.commitPendingNewChat(D2, 'hakimi', t2.token);
});

test('real HTTP endpoints require exact chat, reject OPTIONS/bad JSON, and require explicit JSON mutation', async () => {
  assert.equal((await fetch(base + '/api/persona')).status, 400);
  const optRes = await fetch(base + '/api/persona?conversationId=' + A, { method: 'OPTIONS' });
  assert.equal(optRes.status, 405);
  assert.equal(optRes.headers.get('access-control-allow-origin'), null);

  assert.equal((await fetch(base + '/api/persona?conversationId=' + A, { method: 'POST', body: 'mode=normal' })).status, 403);
  assert.equal(
    (await fetch(base + '/api/persona?conversationId=' + A, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AGY-Persona': '1' },
      body: '{bad json'
    })).status,
    400
  );

  const response = await fetch(base + '/api/persona?conversationId=' + A, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-AGY-Persona': '1' },
    body: JSON.stringify({ mode: 'normal' })
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).mode, 'normal');
  assert.equal((await (await fetch(base + '/api/persona?conversationId=' + B)).json()).mode, 'hakimi');
  mode.setMode(A, 'hakimi');
});

test('real UI buttons switch only their chat and reload the saved mode', async () => {
  const JSDOM = loadJSDOM();
  const html = fs.readFileSync(path.join(plugin, 'sidecars/telemetry/ui.html'), 'utf8');
  const parsed = new JSDOM(html);
  const cardEl = parsed.window.document.getElementById('persona-card');
  assert.ok(cardEl, '#persona-card must exist in ui.html');
  const card = cardEl.outerHTML;
  parsed.window.close();

  const scriptStart = html.indexOf('const personaButtons');
  const loadCallIdx = html.indexOf('loadPersona();', scriptStart);
  assert.ok(scriptStart !== -1 && loadCallIdx !== -1, 'persona script block must exist in ui.html');
  const script = html.slice(scriptStart, loadCallIdx + 'loadPersona();'.length);

  const open = (id) => {
    const dom = new JSDOM(card, { runScripts: 'outside-only', url: base + '/ui.html?conversationId=' + id });
    dom.window.fetch = (url, opts) => fetch(base + url, opts);
    dom.window.eval('const convId=' + JSON.stringify(id) + ';\n' + script);
    return dom;
  };
  const wait = async (predicate) => {
    for (let n = 0; n < 100; n++) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail('UI update timed out');
  };
  mode.setMode(A, 'hakimi');
  const first = open(A);
  const second = open(B);
  try {
    await wait(() => first.window.document.getElementById('persona-hakimi').getAttribute('aria-pressed') === 'true');
    first.window.document.getElementById('persona-normal').click();
    await wait(() => first.window.document.getElementById('persona-normal').getAttribute('aria-pressed') === 'true');
    assert.equal(mode.getMode(A), 'normal');
    assert.equal(mode.getMode(B), 'hakimi');
    await wait(() => second.window.document.getElementById('persona-hakimi').getAttribute('aria-pressed') === 'true');
    const reload = open(A);
    try {
      await wait(() => reload.window.document.getElementById('persona-normal').getAttribute('aria-pressed') === 'true');
    } finally {
      reload.window.close();
    }
    const noId = open('');
    try {
      assert.equal(noId.window.document.getElementById('persona-normal').disabled, true);
    } finally {
      noId.window.close();
    }
  } finally {
    first.window.close();
    second.window.close();
    mode.setMode(A, 'hakimi');
  }
});

test('non-Gemini models switch to distinct non-Gemini cat persona instead of stacking Gemini hakimi.md, while Gemini keeps authentic hakimi.md', () => {
  mode.setMode(B, 'hakimi');

  // 1. All Gemini variants (or omitted modelName) keep authentic hakimi.md and never load non-Gemini persona
  const geminiModels = [
    undefined,
    'gemini-4-carbon-high',
    'gemini-4-hydrogen-xhigh',
    'gemini-4-hydrogen-tiered-high',
    'gemini-4-neon-high',
    'gemini-4-argon-b',
    'Gemini 3.1 Pro (High)',
    'MODEL_PLACEHOLDER_M417',
    'MODEL_PLACEHOLDER_M318',
    'models/gemini-4-hydrogen'
  ];
  for (const m of geminiModels) {
    const res = handleHook('PreInvocation', {
      common: { conversationId: B, ...(m ? { modelName: m } : {}) }
    });
    const msg = res.injectSteps[0].ephemeralMessage;
    assert.ok(msg.startsWith('## 哈基米'), `authentic hakimi.md must lead for Gemini model ${m}`);
    assert.ok(msg.includes('你是哈基米，平时自称“哈基米”或“我”'));
    assert.ok(!msg.includes('猫猫（当前底层模型：'), `Gemini model ${m} must not get non-Gemini persona`);
  }

  // 2. Claude Opus 5.5 (slug & placeholder) swaps in dedicated Opus 猫猫 persona + memory doc, with zero unfilled {{...}} tokens or double parens
  for (const opusId of ['claude-opus-5-5-medium', 'MODEL_PLACEHOLDER_M401']) {
    const opusRes = handleHook('PreInvocation', {
      common: { conversationId: B, modelName: opusId }
    });
    const opusMsg = opusRes.injectSteps[0].ephemeralMessage;
    assert.ok(opusMsg.startsWith('## Opus 猫猫（当前底层模型：Claude Opus 5.5）'));
    assert.ok(!opusMsg.includes('你是哈基米，平时自称“哈基米”或“我”'), 'must not stack conflicting Gemini hakimi.md');
    assert.ok(opusMsg.includes('底层模型是 **Claude Opus 5.5**（若主人问起'));
    assert.ok(!opusMsg.includes('当前档位：'), 'must not inject benchmark tier label that makes model say (Low 档)');
    assert.ok(!opusMsg.includes('）（'), 'must not produce back-to-back parentheses');
    assert.ok(opusMsg.includes('正宗的“哈基米”是 Gemini 那只元气活泼的小猫娘'));
    assert.ok(opusMsg.includes('严禁背设定与闲聊列提纲'));
    assert.ok(opusMsg.includes('“Opus 5.5”、“Opus”、“Claude”'));
    assert.ok(opusMsg.includes('没有原生直读音频（如 `.wav`、`.mp3`）与视频流的真耳朵'));
    assert.ok(opusMsg.includes('抽关键帧为静态图片'));
    assert.ok(opusMsg.includes('## 哈基米的日常回忆'));
    assert.ok(!/\{\{[A-Z0-9_]+\}\}/.test(opusMsg), 'all template variables must be resolved');
    assert.ok(!opusMsg.includes('MODEL_PLACEHOLDER_'));
  }

  // 3. Claude Sonnet & GPT-OSS adapt shortName, aliases, and modality guidance cleanly
  const sonnetRes = handleHook('PreInvocation', {
    common: { conversationId: B, modelName: 'claude-sonnet-5-5-low' }
  });
  const sonnetMsg = sonnetRes.injectSteps[0].ephemeralMessage;
  assert.ok(sonnetMsg.startsWith('## Sonnet 猫猫（当前底层模型：Claude Sonnet 5.5）'));
  assert.ok(sonnetMsg.includes('底层模型是 **Claude Sonnet 5.5**（若主人问起'));
  assert.ok(!sonnetMsg.includes('Low'));
  assert.ok(sonnetMsg.includes('“Sonnet 5.5”、“Sonnet”、“Claude”'));

  const gptOssRes = handleHook('PreInvocation', {
    common: { conversationId: B, modelName: 'gpt-oss-120b-medium' }
  });
  const gptMsg = gptOssRes.injectSteps[0].ephemeralMessage;
  assert.ok(gptMsg.startsWith('## GPT-OSS 猫猫（当前底层模型：GPT-OSS 120B）'));
  assert.ok(gptMsg.includes('底层模型是 **GPT-OSS 120B**（若主人问起'));
  assert.ok(gptMsg.includes('工程工具链辅助'));
  assert.ok(!gptMsg.includes('抽关键帧为静态图片再亲自过目'), 'non-Claude should not assume image vision');

  // 4. Switching back to Gemini immediately restores authentic ## 哈基米
  const backToGemini = handleHook('PreInvocation', {
    common: { conversationId: B, modelName: 'gemini-4-carbon-high' }
  });
  assert.ok(backToGemini.injectSteps[0].ephemeralMessage.startsWith('## 哈基米'));
  assert.ok(!backToGemini.injectSteps[0].ephemeralMessage.includes('Opus 猫猫'));

  // 5. Normal assistant mode on non-Gemini model stays in normal mode without cat persona
  mode.setMode(A, 'normal');
  const normalOpus = handleHook('PreInvocation', {
    common: { conversationId: A, modelName: 'claude-opus-5-5-medium' }
  });
  assert.ok(normalOpus.injectSteps[0].ephemeralMessage.includes('正常助手模式'));
  assert.ok(!normalOpus.injectSteps[0].ephemeralMessage.includes('Opus 猫猫'));
  mode.setMode(A, 'hakimi');

  // 6. Unmapped future MODEL_PLACEHOLDER_* never leaks raw enum; falls back to transcript Model Selection if non-Gemini
  const FUTURE_CONV = '12121212-1212-4212-8212-121212121212';
  const unmappedNoTranscript = handleHook('PreInvocation', {
    common: { conversationId: FUTURE_CONV, modelName: 'MODEL_PLACEHOLDER_M9999' }
  });
  assert.ok(unmappedNoTranscript.injectSteps[0].ephemeralMessage.startsWith('## 哈基米'));
  assert.ok(!unmappedNoTranscript.injectSteps[0].ephemeralMessage.includes('MODEL_PLACEHOLDER_'));

  const logsDir = path.join(tempBrainDefault, FUTURE_CONV, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini 4 Carbon (High) to Claude Opus 6.0 (High).\n</USER_SETTINGS_CHANGE>'
    }) + '\n',
    'utf8'
  );
  const unmappedWithTranscript = handleHook('PreInvocation', {
    common: { conversationId: FUTURE_CONV, modelName: 'MODEL_PLACEHOLDER_M9999' }
  });
  const futureMsg = unmappedWithTranscript.injectSteps[0].ephemeralMessage;
  assert.ok(futureMsg.startsWith('## Opus 猫猫（当前底层模型：Claude Opus 6.0）'));
  assert.ok(futureMsg.includes('底层模型是 **Claude Opus 6.0**（若主人问起'));
  assert.ok(!futureMsg.includes('MODEL_PLACEHOLDER_'));
});

function encodeProtoVarint(val) {
  let n = BigInt(val);
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function encodeProtoTag(fieldNo, wireType) {
  return encodeProtoVarint((BigInt(fieldNo) << 3n) | BigInt(wireType));
}

function encodeProtoVarintField(fieldNo, val) {
  return Buffer.concat([encodeProtoTag(fieldNo, 0), encodeProtoVarint(val)]);
}

function encodeProtoBytesField(fieldNo, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return Buffer.concat([encodeProtoTag(fieldNo, 2), encodeProtoVarint(buf.length), buf]);
}

test('Turn-0 <id>.db synchronous classification blocks Turn-0 subagents, run_workflow, swarm, CLI/SDK automation, and poisoned persona files without stealing tickets', (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (_) {
    t.skip('node:sqlite not available');
    return;
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-convdb-test-'));
  const tempBrain = path.join(tempRoot, 'brain');
  const tempConvs = path.join(tempRoot, 'conversations');
  fs.mkdirSync(tempBrain, { recursive: true });
  fs.mkdirSync(tempConvs, { recursive: true });
  const prevBrain = process.env.AGY_BRAIN_DIR;
  process.env.AGY_BRAIN_DIR = tempBrain;

  const ROOT_CHAT = '20000000-0000-4000-8000-000000000001';
  const TURN0_SUB = '20000000-0000-4000-8000-000000000002';
  const WORKFLOW_DB = '20000000-0000-4000-8000-000000000003';
  const WORKFLOW_SUM_ONLY = '20000000-0000-4000-8000-000000000004';
  const SWARM_WORKER = '20000000-0000-4000-8000-000000000005';
  const SDK_AUTOMATION = '20000000-0000-4000-8000-000000000006';
  const CLI_AGENT = '20000000-0000-4000-8000-000000000007';
  const POISONED_SUB = '20000000-0000-4000-8000-000000000008';
  const REAL_NEW_USER_CHAT = '20000000-0000-4000-8000-000000000009';

  const createConvDb = (cid, { trajectoryType = 4, source = 1, blobBuf = Buffer.alloc(0), parentRefs = [] } = {}) => {
    const db = new DatabaseSync(path.join(tempConvs, `${cid}.db`));
    db.exec(`
      CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id));
      CREATE TABLE parent_references (idx integer, data blob, PRIMARY KEY (idx));
      CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id));
    `);
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run(`traj-${cid.slice(-4)}`, cid, trajectoryType, source);
    db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', blobBuf);
    const insRef = db.prepare('INSERT INTO parent_references VALUES (?, ?)');
    parentRefs.forEach((buf, idx) => insRef.run(idx, buf));
    db.close();
  };

  const writeTranscript = (cid, steps) => {
    const dir = path.join(tempBrain, cid, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  };

  try {
    // 1. Root UI chat: field 6 === self, no parent/subagent/workflow markers
    createConvDb(ROOT_CHAT, {
      trajectoryType: 4,
      source: 1,
      blobBuf: Buffer.concat([
        encodeProtoBytesField(6, ROOT_CHAT),
        encodeProtoBytesField(7, 'file:///f:/gemini/gwork/antigravity')
      ])
    });

    // 2. Turn-0 subagent: 0-byte transcript, NO conversation_summaries.db row yet, scrubbed payload, ONLY <id>.db present!
    createConvDb(TURN0_SUB, {
      trajectoryType: 4,
      source: 1,
      blobBuf: Buffer.concat([
        encodeProtoBytesField(5, ROOT_CHAT),
        encodeProtoBytesField(6, ROOT_CHAT),
        encodeProtoBytesField(8, Buffer.concat([encodeProtoBytesField(1, 'self'), encodeProtoBytesField(2, 'Turn-0 Auditor')])),
        encodeProtoVarintField(17, 1)
      ])
    });
    // Also create empty 0-byte transcript_full.jsonl to match real Turn-0 race condition
    const emptyLogsDir = path.join(tempBrain, TURN0_SUB, '.system_generated', 'logs');
    fs.mkdirSync(emptyLogsDir, { recursive: true });
    fs.writeFileSync(path.join(emptyLogsDir, 'transcript_full.jsonl'), '', 'utf8');

    // 3. run_workflow agent in <id>.db: parent="", depth=0, USER_INPUT at step 0, field 6 = ROOT_CHAT != self, field 12 = workflow spec
    createConvDb(WORKFLOW_DB, {
      trajectoryType: 4,
      source: 1,
      blobBuf: Buffer.concat([
        encodeProtoBytesField(6, ROOT_CHAT),
        encodeProtoBytesField(12, Buffer.concat([
          encodeProtoBytesField(1, encodeProtoBytesField(4, 'research')),
          encodeProtoVarintField(3, 1)
        ]))
      ])
    });
    writeTranscript(WORKFLOW_DB, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nAudit geometry.\n</USER_REQUEST>' }
    ]);

    // 4. Swarm worker in <id>.db (agent_type="worker")
    createConvDb(SWARM_WORKER, {
      trajectoryType: 4,
      source: 1,
      blobBuf: Buffer.concat([
        encodeProtoBytesField(5, ROOT_CHAT),
        encodeProtoBytesField(6, ROOT_CHAT),
        encodeProtoBytesField(8, Buffer.concat([encodeProtoBytesField(1, 'worker'), encodeProtoBytesField(2, 'Swarm Worker (verifier)')])),
        encodeProtoVarintField(17, 1)
      ])
    });

    // 5. SDK automation (source === 19) & CLI agent (trajectory_type === 17, source === 18)
    createConvDb(SDK_AUTOMATION, {
      trajectoryType: 4,
      source: 19,
      blobBuf: Buffer.concat([encodeProtoBytesField(6, SDK_AUTOMATION), encodeProtoBytesField(12, encodeProtoBytesField(2, 'campus-handoff'))])
    });
    createConvDb(CLI_AGENT, {
      trajectoryType: 17,
      source: 18,
      blobBuf: encodeProtoBytesField(6, CLI_AGENT)
    });

    // 6. Poisoned subagent with pre-existing persona_<id>.json on disk
    createConvDb(POISONED_SUB, {
      trajectoryType: 4,
      source: 1,
      blobBuf: Buffer.concat([
        encodeProtoBytesField(5, ROOT_CHAT),
        encodeProtoBytesField(6, ROOT_CHAT),
        encodeProtoVarintField(17, 1)
      ])
    });
    mode.setMode(POISONED_SUB, 'hakimi');
    assert.equal(fs.existsSync(path.join(temp, `persona_${POISONED_SUB}.json`)), true);

    // 7. run_workflow fallback via conversation_summaries.db ONLY (no <id>.db, depth=0, parent='', agent_name='research', USER_INPUT at step 0)
    const sumDb = new DatabaseSync(path.join(tempRoot, 'conversation_summaries.db'));
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        agent_name TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER
      );
    `);
    sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(WORKFLOW_SUM_ONLY, 'research', '', 0);
    sumDb.close();
    writeTranscript(WORKFLOW_SUM_ONLY, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nWorkflow prompt.\n</USER_REQUEST>' }
    ]);

    // Stage a 'normal' new-chat ticket and hammer PreInvocation with ALL non-interactive sessions
    const staged = mode.stagePendingNewChat('normal', 'tok-turn0-convdb-safe');

    for (const cid of [TURN0_SUB, WORKFLOW_DB, WORKFLOW_SUM_ONLY, SWARM_WORKER, SDK_AUTOMATION, CLI_AGENT, POISONED_SUB]) {
      assert.equal(mode.isSubagentConversation(cid, {}), true, `${cid} must be classified as non-interactive/subagent`);
      assert.equal(mode.resolveModeForHook(cid, { preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 0 } }), null);
      assert.deepEqual(
        handleHook('PreInvocation', {
          common: { conversationId: cid },
          preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 0 }
        }),
        {},
        `${cid} must emit empty hook response`
      );
    }

    // None of the non-pooled child sessions created persona files (except pre-poisoned POISONED_SUB which was still ignored)
    for (const cid of [TURN0_SUB, WORKFLOW_DB, WORKFLOW_SUM_ONLY, SWARM_WORKER, SDK_AUTOMATION, CLI_AGENT]) {
      assert.equal(fs.existsSync(path.join(temp, `persona_${cid}.json`)), false);
    }

    // Staged 'normal' ticket is 100% preserved for the real new root user chat!
    createConvDb(REAL_NEW_USER_CHAT, {
      trajectoryType: 4,
      source: 1,
      blobBuf: encodeProtoBytesField(6, REAL_NEW_USER_CHAT)
    });
    const realUserHook = handleHook('PreInvocation', {
      common: { conversationId: REAL_NEW_USER_CHAT },
      preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 1 }
    });
    assert.equal(realUserHook.injectSteps.length, 1);
    assert.ok(realUserHook.injectSteps[0].ephemeralMessage.includes('正常助手模式'));
    assert.equal(mode.getMode(REAL_NEW_USER_CHAT), 'normal');
    mode.commitPendingNewChat(REAL_NEW_USER_CHAT, 'normal', staged.token);

    // Root chat without ticket gets default 'hakimi'
    const rootDefault = handleHook('PreInvocation', { common: { conversationId: ROOT_CHAT } });
    assert.equal(rootDefault.injectSteps.length, 1);
    assert.ok(rootDefault.injectSteps[0].ephemeralMessage.includes('## 哈基米'));
  } finally {
    if (prevBrain === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrain;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('UI side-question forks (trajectory_type=22 and conversation_parents) inherit parent mode, support multi-hop/cycle safety, and never steal staged tickets', (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (_) {
    t.skip('node:sqlite not available');
    return;
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-sideq-test-'));
  const tempBrain = path.join(tempRoot, 'brain');
  const tempConvs = path.join(tempRoot, 'conversations');
  fs.mkdirSync(tempBrain, { recursive: true });
  fs.mkdirSync(tempConvs, { recursive: true });
  const prevBrain = process.env.AGY_BRAIN_DIR;
  process.env.AGY_BRAIN_DIR = tempBrain;

  const PARENT_NORMAL = '30000000-0000-4000-8000-000000000001';
  const SIDE_Q_DB = '30000000-0000-4000-8000-000000000002';
  const SIDE_Q_HOP2 = '30000000-0000-4000-8000-000000000003';
  const CYCLE_1 = '30000000-0000-4000-8000-000000000004';
  const CYCLE_2 = '30000000-0000-4000-8000-000000000005';
  const REAL_NEW_HAKIMI = '30000000-0000-4000-8000-000000000006';

  const makeParentRefBlob = (parentTrajId, stepIdx, parentType, parentCascadeId) =>
    Buffer.concat([
      encodeProtoBytesField(1, parentTrajId),
      encodeProtoVarintField(2, stepIdx),
      encodeProtoVarintField(3, parentType),
      encodeProtoVarintField(4, 15),
      encodeProtoVarintField(5, 2),
      encodeProtoBytesField(6, parentCascadeId)
    ]);

  try {
    // Parent chat is explicitly in 'normal' mode
    mode.setMode(PARENT_NORMAL, 'normal');

    // Side-question 1 via <id>.db (trajectory_type === 22, idx=0 -> PARENT_NORMAL, idx=1 -> self after compaction, 0 rows in conversation_summaries)
    const sqDb = new DatabaseSync(path.join(tempConvs, `${SIDE_Q_DB}.db`));
    sqDb.exec(`
      CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id));
      CREATE TABLE parent_references (idx integer, data blob, PRIMARY KEY (idx));
      CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id));
    `);
    sqDb.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run('traj-sq1', SIDE_Q_DB, 22, 1);
    sqDb.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', encodeProtoBytesField(6, SIDE_Q_DB));
    sqDb.prepare('INSERT INTO parent_references VALUES (?, ?)').run(
      0,
      makeParentRefBlob('1bdc210d-6aea-4f96-810a-0be364cf09b3', 1467, 4, PARENT_NORMAL)
    );
    sqDb.prepare('INSERT INTO parent_references VALUES (?, ?)').run(
      1,
      makeParentRefBlob('ff523980-934b-435f-9e16-974ac53b7a44', 1476, 22, SIDE_Q_DB)
    );
    sqDb.close();

    // Side-question 2 (chained PARENT_NORMAL -> SIDE_Q_DB -> SIDE_Q_HOP2) and cycle pair via conversation_parents in conversation_summaries.db
    const sumDb = new DatabaseSync(path.join(tempRoot, 'conversation_summaries.db'));
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        agent_name TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER
      );
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
    const insPar = sumDb.prepare('INSERT INTO conversation_parents VALUES (?, ?)');
    insPar.run(SIDE_Q_HOP2, SIDE_Q_DB);
    insPar.run(CYCLE_1, CYCLE_2);
    insPar.run(CYCLE_2, CYCLE_1);
    sumDb.close();

    // Stage a pending 'hakimi' ticket for a future new chat — side questions MUST NOT claim it!
    const staged = mode.stagePendingNewChat('hakimi', 'tok-sideq-must-not-steal');

    assert.equal(mode.isSubagentConversation(SIDE_Q_DB, {}), false);
    assert.equal(mode.isSideQuestionConversation(SIDE_Q_DB), true);
    assert.equal(mode.getMode(SIDE_Q_DB), 'normal');

    const sq1Res = handleHook('PreInvocation', {
      common: { conversationId: SIDE_Q_DB },
      preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 1 }
    });
    assert.equal(sq1Res.injectSteps.length, 1);
    assert.ok(sq1Res.injectSteps[0].ephemeralMessage.includes('正常助手模式'));
    assert.equal(fs.existsSync(path.join(temp, `persona_${SIDE_Q_DB}.json`)), false);

    // 2-hop side question also inherits 'normal' from PARENT_NORMAL without stealing ticket
    const sq2Res = handleHook('PreInvocation', {
      common: { conversationId: SIDE_Q_HOP2 },
      preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 1 }
    });
    assert.equal(sq2Res.injectSteps.length, 1);
    assert.ok(sq2Res.injectSteps[0].ephemeralMessage.includes('正常助手模式'));

    // Cycle safety: terminates cleanly and falls back to default mode without stealing ticket
    const prevDefault = process.env.AGY_HUD_DEFAULT_PERSONA;
    process.env.AGY_HUD_DEFAULT_PERSONA = 'normal';
    try {
      const cycRes = handleHook('PreInvocation', {
        common: { conversationId: CYCLE_1 },
        preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 1 }
      });
      assert.ok(cycRes.injectSteps[0].ephemeralMessage.includes('正常助手模式'));
    } finally {
      if (prevDefault === undefined) delete process.env.AGY_HUD_DEFAULT_PERSONA;
      else process.env.AGY_HUD_DEFAULT_PERSONA = prevDefault;
    }

    // Staged 'hakimi' ticket is still untouched for a genuine new root chat (even when default is temporarily 'normal')
    process.env.AGY_HUD_DEFAULT_PERSONA = 'normal';
    try {
      const newChatRes = handleHook('PreInvocation', {
        common: { conversationId: REAL_NEW_HAKIMI },
        preInvocationHookArgs: { invocationNum: 0, initialNumSteps: 1 }
      });
      assert.ok(newChatRes.injectSteps[0].ephemeralMessage.includes('## 哈基米'));
      assert.equal(mode.getMode(REAL_NEW_HAKIMI), 'hakimi');
      mode.commitPendingNewChat(REAL_NEW_HAKIMI, 'hakimi', staged.token);
    } finally {
      delete process.env.AGY_HUD_DEFAULT_PERSONA;
    }

    // Explicit override on a side question is honored
    mode.setMode(SIDE_Q_DB, 'hakimi');
    const sqOverride = handleHook('PreInvocation', { common: { conversationId: SIDE_Q_DB } });
    assert.ok(sqOverride.injectSteps[0].ephemeralMessage.includes('## 哈基米'));
  } finally {
    if (prevBrain === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrain;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('smoke check against real on-disk ~/.gemini/antigravity/conversations/*.db when present', (t) => {
  const realConvDir = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
  if (!fs.existsSync(realConvDir)) {
    t.skip('no local Antigravity conversations directory');
    return;
  }

  const prevBrain = process.env.AGY_BRAIN_DIR;
  const prevConv = process.env.AGY_CONVERSATIONS_DIR;
  delete process.env.AGY_BRAIN_DIR;
  delete process.env.AGY_CONVERSATIONS_DIR;

  try {
    const hasDb = (id) => fs.existsSync(path.join(realConvDir, `${id}.db`));

    // Real root chat
    const ROOT_ID = '3d099f5b-aac4-46f8-8b79-324d032e8810';
    if (hasDb(ROOT_ID)) {
      assert.equal(mode.isSubagentConversation(ROOT_ID, {}), false);
      assert.equal(mode.isSideQuestionConversation(ROOT_ID), false);
    }

    // Real subagent, run_workflow, browser subagent, and SDK automation
    for (const childId of [
      'dde8929b-a76e-44af-a305-aa858e904b47', // subagent
      '6f392ddb-9f6a-4fa8-a292-18cde72ba9ae', // run_workflow
      '3a71a5f1-f1e5-4813-a65b-aa2821da9e99', // browser
      '1386d17d-75e3-4e60-ab1f-587e28720075'  // sdk_automation (source=19)
    ]) {
      if (hasDb(childId)) {
        assert.equal(mode.isSubagentConversation(childId, {}), true, `real child DB ${childId} must be detected`);
        assert.equal(mode.resolveModeForHook(childId, {}), null, `real child DB ${childId} must resolve to null`);
      }
    }

    // Real UI side-question fork e904ed58 -> parent 7e1388f9
    const REAL_SIDE_Q = 'e904ed58-99d2-4d6c-85cb-f408d6be3573';
    const REAL_PARENT = '7e1388f9-79c4-435a-a35c-d8e84a5a29e3';
    if (hasDb(REAL_SIDE_Q) && hasDb(REAL_PARENT)) {
      assert.equal(mode.isSubagentConversation(REAL_SIDE_Q, {}), false);
      assert.equal(mode.isSideQuestionConversation(REAL_SIDE_Q), true);
      mode.setMode(REAL_PARENT, 'normal');
      assert.equal(mode.resolveModeForHook(REAL_SIDE_Q, {}), 'normal');
    }
  } finally {
    if (prevBrain !== undefined) process.env.AGY_BRAIN_DIR = prevBrain;
    if (prevConv !== undefined) process.env.AGY_CONVERSATIONS_DIR = prevConv;
  }
});
