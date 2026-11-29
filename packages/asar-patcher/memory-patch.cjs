'use strict';

const MEMORY_PATCH_MARKER = 'Antigravity Memory Auto-Release Patch';

function replaceExactOnce(content, target, replacement, label) {
  if (!content.includes(target)) {
    throw new Error(`${MEMORY_PATCH_MARKER}: missing anchor "${label}"`);
  }
  return content.replace(target, replacement);
}

/**
 * Inject soft Go memory limit defaults into dist/languageServer.js so long sessions
 * return unused Go heap spans back to the OS without killing active conversations.
 */
function transformLanguageServer(content) {
  if (typeof content !== 'string' || !content) return content;
  if (content.includes(MEMORY_PATCH_MARKER)) return content;

  const anchor = "env['AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP'] = '1';";
  const replacement = [
    anchor,
    `        // ${MEMORY_PATCH_MARKER}`,
    "        if (!env['GOMEMLIMIT']) env['GOMEMLIMIT'] = '512MiB';",
    "        if (!env['GOGC']) env['GOGC'] = '50';"
  ].join('\n');

  return replaceExactOnce(content, anchor, replacement, 'dist/languageServer.js:AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP');
}

/**
 * Close the startup splash WebContentsView inside cleanupOverlay instead of keeping
 * its renderer alive until window close.
 */
function transformLoadingOverlay(content) {
  if (typeof content !== 'string' || !content) return content;
  if (content.includes(MEMORY_PATCH_MARKER)) return content;

  const pattern = /([ \t]*)if\s*\(!win\.isDestroyed\?\.\(\)\)\s*\{\r?\n([ \t]*)win\.off\?\.\('resize',\s*updateBounds\);/;
  const match = pattern.exec(content);
  if (!match) {
    throw new Error(`${MEMORY_PATCH_MARKER}: missing anchor "dist/loadingOverlay.js:cleanupOverlay"`);
  }
  const indent = match[1];
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const injection = [
    `${indent}// ${MEMORY_PATCH_MARKER}`,
    `${indent}try {`,
    `${indent}    if (!view.webContents?.isDestroyed?.()) {`,
    `${indent}        view.webContents.close?.();`,
    `${indent}    }`,
    `${indent}}`,
    `${indent}catch (_) {}`,
    match[0]
  ].join(eol);

  return content.slice(0, match.index) + injection + content.slice(match.index + match[0].length);
}

/**
 * Tighten hidden WebContentsView tab budgets, throttle inactive background tabs, and
 * evict/rehydrate idle tabs on two tiers (5 min regular, 20 min agent-owned; never active steps).
 */
function transformWcvBrowserRegistry(content) {
  if (typeof content !== 'string' || !content) return content;
  if (content.includes(MEMORY_PATCH_MARKER)) return content;

  let patched = content;

  patched = replaceExactOnce(
    patched,
    'exports.MAX_HIDDEN_WCV_TABS = 20;',
    `exports.MAX_HIDDEN_WCV_TABS = 4; // ${MEMORY_PATCH_MARKER}`,
    'dist/wcvBrowserRegistry.js:MAX_HIDDEN_WCV_TABS'
  );

  patched = replaceExactOnce(
    patched,
    'exports.DEFAULT_MIN_HIDDEN_WCV_TABS = 3;',
    'exports.DEFAULT_MIN_HIDDEN_WCV_TABS = 0;',
    'dist/wcvBrowserRegistry.js:DEFAULT_MIN_HIDDEN_WCV_TABS'
  );

  patched = replaceExactOnce(
    patched,
    'exports.DEFAULT_HIDDEN_WCV_MEMORY_BUDGET_BYTES = 2 * 1024 * 1024 * 1024;',
    [
      'exports.DEFAULT_HIDDEN_WCV_MEMORY_BUDGET_BYTES = 512 * 1024 * 1024;',
      'exports.USER_HIDDEN_IDLE_EVICT_MS = 5 * 60 * 1000;',
      'exports.AGENT_HIDDEN_IDLE_EVICT_MS = 20 * 60 * 1000;'
    ].join('\n'),
    'dist/wcvBrowserRegistry.js:DEFAULT_HIDDEN_WCV_MEMORY_BUDGET_BYTES'
  );

  const idleMethods = [
    '    clearHiddenIdleTimer(entry) {',
    '        if (entry.hiddenIdleTimer !== undefined) {',
    '            clearTimeout(entry.hiddenIdleTimer);',
    '            entry.hiddenIdleTimer = undefined;',
    '        }',
    '    }',
    '    armHiddenIdleTimer(entry) {',
    '        this.clearHiddenIdleTimer(entry);',
    '        if (entry.visible ||',
    '            entry.pinned ||',
    '            entry.isAgentStepActive ||',
    '            entry.remoteStreamActive ||',
    '            entry.remoteControlActive ||',
    '            this.operationPins.has(entry.tabKey)) {',
    '            return;',
    '        }',
    '        const ttlMs = entry.everAgentOwned',
    '            ? (this.options.agentHiddenIdleEvictMs ?? exports.AGENT_HIDDEN_IDLE_EVICT_MS)',
    '            : (this.options.userHiddenIdleEvictMs ?? exports.USER_HIDDEN_IDLE_EVICT_MS);',
    '        if (!Number.isFinite(ttlMs) || ttlMs <= 0) {',
    '            return;',
    '        }',
    '        entry.hiddenIdleTimer = setTimeout(() => {',
    '            entry.hiddenIdleTimer = undefined;',
    '            if (this.entries.get(entry.tabKey) !== entry ||',
    '                entry.visible ||',
    '                entry.pinned ||',
    '                entry.isAgentStepActive ||',
    '                entry.remoteStreamActive ||',
    '                entry.remoteControlActive ||',
    '                this.operationPins.has(entry.tabKey) ||',
    '                entry.view.webContents.isDestroyed()) {',
    '                return;',
    '            }',
    '            const snap = this.toSnapshot(entry);',
    '            this.evicted.set(entry.tabKey, {',
    '                url: snap.url,',
    '                title: snap.title,',
    '                partition: entry.partition,',
    '                hubSenderId: entry.hubSender.id,',
    '                parentWindow: entry.parentWindow,',
    '                history: captureHistory(entry.view.webContents),',
    '                ...(entry.everAgentOwned ? { everAgentOwned: true } : {}),',
    '            });',
    '            this.dispose(entry.tabKey, false);',
    '        }, ttlMs);',
    '        entry.hiddenIdleTimer.unref?.();',
    '    }',
    '    clearSlotTransitionTimer(entry) {'
  ].join('\n');

  patched = replaceExactOnce(
    patched,
    '    clearSlotTransitionTimer(entry) {',
    idleMethods,
    'dist/wcvBrowserRegistry.js:clearSlotTransitionTimer'
  );

  patched = replaceExactOnce(
    patched,
    '        entry.visible = true;\n        entry.lastShownAt = this.now();',
    [
      '        entry.visible = true;',
      '        entry.lastShownAt = this.now();',
      '        this.clearHiddenIdleTimer(entry);',
      '        entry.view.webContents.setBackgroundThrottling?.(false);'
    ].join('\n'),
    'dist/wcvBrowserRegistry.js:show'
  );

  patched = replaceExactOnce(
    patched,
    '        this.mutate(tabKey, (entry) => {\n            entry.isAgentStepActive = active;',
    [
      '        this.mutate(tabKey, (entry) => {',
      '            entry.isAgentStepActive = active;',
      '            if (active) {',
      '                this.clearHiddenIdleTimer(entry);',
      '                if (!entry.view.webContents.isDestroyed()) {',
      '                    entry.view.webContents.setBackgroundThrottling?.(false);',
      '                }',
      '            }',
      '            else if (!entry.visible && !this.isStreamKeepaliveEntry(entry) && !entry.remoteControlActive && !entry.view.webContents.isDestroyed()) {',
      '                entry.view.webContents.setBackgroundThrottling?.(true);',
      '                this.armHiddenIdleTimer(entry);',
      '            }'
    ].join('\n'),
    'dist/wcvBrowserRegistry.js:setAgentStepActive'
  );

  patched = replaceExactOnce(
    patched,
    '        this.clearFindTokens(entry);\n        this.clearClipRevealTimer(entry);\n        this.clearSlotTransitionTimer(entry);',
    [
      '        this.clearFindTokens(entry);',
      '        this.clearClipRevealTimer(entry);',
      '        this.clearSlotTransitionTimer(entry);',
      '        this.clearHiddenIdleTimer(entry);'
    ].join('\n'),
    'dist/wcvBrowserRegistry.js:dispose'
  );

  patched = replaceExactOnce(
    patched,
    '    parkHiddenView(entry) {\n        entry.visible = false;\n        entry.isSlotTransitioning = false;\n        this.clearSlotTransitionTimer(entry);',
    [
      '    parkHiddenView(entry) {',
      '        entry.visible = false;',
      '        entry.isSlotTransitioning = false;',
      '        this.clearSlotTransitionTimer(entry);',
      '        if (!entry.isAgentStepActive && !this.isStreamKeepaliveEntry(entry) && !entry.remoteControlActive && !entry.view.webContents.isDestroyed()) {',
      '            entry.view.webContents.setBackgroundThrottling?.(true);',
      '            this.armHiddenIdleTimer(entry);',
      '        }'
    ].join('\n'),
    'dist/wcvBrowserRegistry.js:parkHiddenView'
  );

  return patched;
}

/**
 * Verify all memory-patched ASAR targets present in a patched ASAR buffer carry our marker.
 */
function verifyMemoryPatchedAsar(extractTextFn) {
  for (const rel of ['dist/languageServer.js', 'dist/loadingOverlay.js', 'dist/wcvBrowserRegistry.js']) {
    const text = extractTextFn(rel);
    if (text && !text.includes(MEMORY_PATCH_MARKER)) {
      throw new Error(`${rel} 缺少内存自动释放补丁标记 (${MEMORY_PATCH_MARKER})`);
    }
  }
  return true;
}

module.exports = {
  MEMORY_PATCH_MARKER,
  transformLanguageServer,
  transformLoadingOverlay,
  transformWcvBrowserRegistry,
  verifyMemoryPatchedAsar
};
