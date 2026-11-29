'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const fp = require(path.join(ROOT, 'packages', 'asar-patcher', 'fast-patch.cjs'));
const memoryPatch = require(path.join(ROOT, 'packages', 'asar-patcher', 'memory-patch.cjs'));

const APP_JS_PATH = path.join(ROOT, 'packages', 'swarm-zh', 'assets', 'sidecars', 'swarm_board', 'app.js');
const REAL_BAK_ASAR = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'Programs', 'antigravity', 'resources', 'app.asar.bak'
);

function loadPatchedWcvRegistryModule(sourceText, overrides = {}) {
  const mod = { exports: {} };
  const noop = () => {};
  const noopCtrl = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'isEnabled') return () => false;
      if (prop === 'isNetworkTrackableContents') return () => false;
      return noop;
    }
  });
  const stubModules = {
    electron: {
      ipcMain: { handle: noop, on: noop },
      WebContentsView: function WebContentsView() {},
      app: { getAppMetrics: () => [] },
    },
    './deviceChooser': { deviceChooserController: noopCtrl },
    './beyondcorpPac': { configureWebviewSessionProxy: async () => {} },
    './utils': {
      getHubClipView: () => null,
      getHubCurtainView: () => ({}),
      getHubView: () => ({}),
      setHubSurfaceTransparent: noop,
      registerWindowWebContents: noop,
      ...(overrides.utils || {}),
    },
    './webauthn': { configureSessionWebAuthn: noop, attachWebviewWebAuthnUserActivationTracking: noop },
    './guestDialogController': { guestDialogController: { disposeGuest: noop } },
    './isolatedWorldExec': {
      POPUP_GUARD_ISOLATED_WORLD_ID: 1,
      dismissNativeGuestPopups: noop,
      executeJavaScriptInIsolatedWorldWhenReady: async () => {},
    },
    './guestAgentControl': noopCtrl,
    './guestPromptController': { guestPromptController: noopCtrl },
    './guestWebMcpController': { guestWebMcpController: noopCtrl },
    './webviewBrowser': {
      isExternalOnlyAuthUrl: () => false,
      validateWebviewNavigationUrl: () => ({ allowed: true }),
      configureWebviewBrowserContents: noop,
    },
    './guestNetworkController': {
      guestNetworkController: noopCtrl,
      isNetworkTrackableContents: () => false,
    },
  };

  const wrapped = `(function (exports, require, module, __filename, __dirname) {\n${sourceText}\n})`;
  const fn = vm.runInThisContext(wrapped, { filename: 'wcvBrowserRegistry.patched.js' });
  fn(mod.exports, (id) => {
    if (Object.prototype.hasOwnProperty.call(stubModules, id)) return stubModules[id];
    throw new Error(`Unexpected require inside wcvBrowserRegistry sandbox: ${id}`);
  }, mod, 'wcvBrowserRegistry.patched.js', ROOT);
  return mod.exports;
}

function makeFakeEntry(tabKey, id, opts = {}) {
  let destroyed = false;
  let throttled = false;
  let closedCount = 0;
  const wc = {
    id,
    isDestroyed: () => destroyed,
    close: () => { destroyed = true; closedCount++; },
    setBackgroundThrottling: (val) => { throttled = Boolean(val); },
    setAudioMuted: () => {},
    getURL: () => opts.url || `https://example.com/${tabKey}`,
    getTitle: () => opts.title || tabKey,
    canGoBack: () => false,
    canGoForward: () => false,
    isLoading: () => false,
    navigationHistory: {
      getAllEntries: () => [{ url: opts.url || `https://example.com/${tabKey}`, title: tabKey }],
      getActiveIndex: () => 0,
    },
  };
  const view = { webContents: wc, setBounds: () => {}, setVisible: () => {} };
  const parentWindow = {
    isDestroyed: () => false,
    contentView: { children: [], addChildView: () => {}, removeChildView: () => {} },
  };
  return {
    tabKey,
    webContentsId: id,
    view,
    parentWindow,
    hubSender: { id: 99 },
    partition: 'persist:hub-browser-test',
    visible: false,
    pinned: Boolean(opts.pinned),
    isAgentStepActive: Boolean(opts.isAgentStepActive),
    everAgentOwned: Boolean(opts.everAgentOwned),
    remoteStreamActive: false,
    remoteControlActive: false,
    lastShownAt: Date.now(),
    lastUrl: opts.url || `https://example.com/${tabKey}`,
    lastTitle: opts.title || tabKey,
    _inspect: () => ({ destroyed, throttled, closedCount }),
  };
}

describe('memory-patch core & real ASAR dry-run', () => {
  test('swarm_board/app.js pauses polling when document.hidden and passes syntax check', () => {
    const text = fs.readFileSync(APP_JS_PATH, 'utf8');
    assert.ok(text.includes('document.hidden'), 'app.js must check document.hidden');
    assert.ok(text.includes("addEventListener('visibilitychange'"), 'app.js must resume on visibilitychange');
    execFileSync(process.execPath, ['--check', APP_JS_PATH], { stdio: 'pipe' });
  });

  test('in-memory dry-run against real app.asar.bak succeeds and is idempotent', () => {
    if (!fs.existsSync(REAL_BAK_ASAR)) {
      return;
    }
    const sourceBuf = fs.readFileSync(REAL_BAK_ASAR);
    const patchedBuf1 = fp.patchAsarBufferInMemory(sourceBuf, {});
    fp.verifyPatchedAsarIntegrity(patchedBuf1, { expectChinese: fp.shouldEnableChinese({}) });

    // Second pass must also succeed idempotently
    const patchedBuf2 = fp.patchAsarBufferInMemory(patchedBuf1, {});
    fp.verifyPatchedAsarIntegrity(patchedBuf2, { expectChinese: fp.shouldEnableChinese({}) });

    const lsText = fp.extractAsarFileText(patchedBuf1, 'dist/languageServer.js');
    assert.ok(lsText.includes(memoryPatch.MEMORY_PATCH_MARKER));
    assert.ok(lsText.includes("env['GOMEMLIMIT'] = '512MiB'"));
    assert.ok(lsText.includes("env['GOGC'] = '50'"));

    const loText = fp.extractAsarFileText(patchedBuf1, 'dist/loadingOverlay.js');
    assert.ok(loText.includes(memoryPatch.MEMORY_PATCH_MARKER));
    assert.ok(loText.includes('view.webContents.close?.()'));

    const wcvText = fp.extractAsarFileText(patchedBuf1, 'dist/wcvBrowserRegistry.js');
    assert.ok(wcvText.includes('exports.MAX_HIDDEN_WCV_TABS = 4;'));
    assert.ok(wcvText.includes('exports.DEFAULT_MIN_HIDDEN_WCV_TABS = 0;'));
    assert.ok(wcvText.includes('512 * 1024 * 1024'));
    assert.ok(wcvText.includes('USER_HIDDEN_IDLE_EVICT_MS = 5 * 60 * 1000'));
    assert.ok(wcvText.includes('AGENT_HIDDEN_IDLE_EVICT_MS = 20 * 60 * 1000'));
  });

  test('patched WcvBrowserRegistry behavior: 2-tier eviction, throttling, and active-step protection', async () => {
    if (!fs.existsSync(REAL_BAK_ASAR)) {
      return;
    }
    const sourceBuf = fs.readFileSync(REAL_BAK_ASAR);
    const patchedBuf = fp.patchAsarBufferInMemory(sourceBuf, {});
    const wcvText = fp.extractAsarFileText(patchedBuf, 'dist/wcvBrowserRegistry.js');
    const mod = loadPatchedWcvRegistryModule(wcvText);

    const reg = new mod.WcvBrowserRegistry({
      userHiddenIdleEvictMs: 40,
      agentHiddenIdleEvictMs: 140,
    });

    // 1. Regular hidden tab throttles & evicts at userHiddenIdleEvictMs (40ms)
    const userTab = makeFakeEntry('tab-user', 101, { url: 'https://user.example/' });
    reg.entries.set(userTab.tabKey, userTab);
    reg.byWebContentsId.set(userTab.webContentsId, userTab);
    reg.parkHiddenView(userTab);
    assert.equal(userTab._inspect().throttled, true);

    // 2. Agent-owned idle tab throttles, survives 40ms user tier, evicts at 140ms agent tier
    const agentTab = makeFakeEntry('tab-agent', 102, {
      url: 'https://docs.qq.com/sheet',
      everAgentOwned: true,
    });
    reg.entries.set(agentTab.tabKey, agentTab);
    reg.byWebContentsId.set(agentTab.webContentsId, agentTab);
    reg.parkHiddenView(agentTab);
    assert.equal(agentTab._inspect().throttled, true);

    // 3. Active agent step tab NEVER throttles and NEVER evicts
    const activeTab = makeFakeEntry('tab-active', 103, {
      url: 'https://taobao.com/working',
      everAgentOwned: true,
      isAgentStepActive: true,
    });
    reg.entries.set(activeTab.tabKey, activeTab);
    reg.byWebContentsId.set(activeTab.webContentsId, activeTab);
    reg.parkHiddenView(activeTab);
    assert.equal(activeTab._inspect().throttled, false);

    await new Promise((r) => setTimeout(r, 85));
    // Regular tab evicted; agent & active tabs preserved!
    assert.equal(reg.entries.has('tab-user'), false);
    assert.equal(userTab._inspect().closedCount, 1);
    assert.equal(reg.evicted.get('tab-user')?.url, 'https://user.example/');
    assert.equal(reg.entries.has('tab-agent'), true);
    assert.equal(reg.entries.has('tab-active'), true);

    await new Promise((r) => setTimeout(r, 110));
    // Agent idle tab now evicted preserving everAgentOwned; active-step tab STILL alive!
    assert.equal(reg.entries.has('tab-agent'), false);
    assert.equal(reg.evicted.get('tab-agent')?.everAgentOwned, true);
    assert.equal(reg.entries.has('tab-active'), true);
    assert.equal(activeTab._inspect().destroyed, false);

    // When active step finishes while hidden, throttling + timer arm; show() cancels & unthrottles
    reg.setAgentStepActive('tab-active', false);
    assert.equal(activeTab._inspect().throttled, true);
    assert.ok(activeTab.hiddenIdleTimer !== undefined);
    reg.show('tab-active', { x: 0, y: 0, width: 800, height: 600 }, activeTab.parentWindow);
    assert.equal(activeTab._inspect().throttled, false);
    assert.equal(activeTab.hiddenIdleTimer, undefined);
    reg.dispose('tab-active', true);
  });
});
