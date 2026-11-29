#!/usr/bin/env node
'use strict';

/**
 * Antigravity Unified CLI Manager
 * - Orchestrates packages/hud (Hooks + Telemetry Sidecar + Composer HUD + Persona Switcher)
 * - Orchestrates packages/asar-patcher (In-memory app.asar patcher + memory auto-release + i18n sync)
 * - Orchestrates packages/swarm-zh (Offline Simplified Chinese patch for Swarm Board)
 * - Orchestrates packages/backend-1m (Go pclntab 1M context & rules budget binary patcher)
 */

const fs = require('fs');
const path = require('path');
const hud = require('./packages/hud/index.cjs');
const parser = require('./packages/hud/plugin/scripts/telemetry-parser.cjs');
const { fastPatchAsar } = require('./packages/asar-patcher/fast-patch.cjs');

const {
  getGlobalPluginTargetDir,
  getCandidateAsarPaths,
  findAsarPath,
  installPlugin,
  cleanupLegacyTelemetrySnapshots,
  getHudBundleScript,
  getMainIpcScript,
  isAsarHudPatched,
  HUD_MARKER_START,
  HUD_MARKER_END
} = hud;

/**
 * Patch the client through the single in-memory engine (packages/asar-patcher/fast-patch.cjs),
 * which preserves the official app.asar.unpacked layout, keeps a pristine backup and swaps atomically.
 */
function patchClientAsar(customPath, options = {}) {
  const res = fastPatchAsar({
    customPath,
    hudOnly: Boolean(options.hudOnly),
    skipPlugins: true
  });
  const desc = res && res.enableChinese === false
    ? '客户端输入框底栏 HUD 胶囊 + 角色选择器注入完成 (HUD-Only 模式)！'
    : '客户端汉化 + 输入框底栏 HUD 胶囊注入完成！';
  console.log(`[OK] [2/2] ${desc}`);
  return res;
}

function formatCompactTokens(n) {
  const num = Number(n || 0);
  if (num >= 1000000) return `${(num / 1000000).toFixed(2)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return String(num);
}

function printDailyReport(options = {}) {
  if (typeof parser.getDailyModelUsage !== 'function') return null;
  const usage = parser.getDailyModelUsage(options);
  if (!usage) return null;

  const targetDate = options.date || usage.todayKey;
  const day = (usage.days && usage.days[targetDate]) || usage.today || {
    date: targetDate,
    totalTokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    mainTokens: 0,
    subagentTokens: 0,
    turnCount: 0,
    sessionCount: 0,
    cacheHitRate: 0,
    models: []
  };

  console.log('============================================================');
  console.log(`[DAILY] 每日各模型 Token 消耗统计 (${day.date}${day.date === usage.todayKey ? ' · 今日' : ''})`);
  console.log('============================================================');
  console.log(`• 当日总消耗:     Σ ${day.totalTokens.toLocaleString()} (${formatCompactTokens(day.totalTokens)}) | ${day.sessionCount} 个会话 · ${day.turnCount} 轮推理`);
  console.log(`• 输入/缓存/输出: 新增 +${day.inputTokens.toLocaleString()} | 缓存命中 ${day.cacheReadTokens.toLocaleString()} (${day.cacheHitRate}%) | 输出 ${day.outputTokens.toLocaleString()} (思考 ${day.thinkingTokens.toLocaleString()})`);
  if (day.subagentTokens > 0) {
    console.log(`• 主会话/子代理:  主会话 ${formatCompactTokens(day.mainTokens)} | 子代理 ${formatCompactTokens(day.subagentTokens)}`);
  }
  if (usage.weekly) {
    const w = usage.weekly;
    console.log(`• 近 7 天汇总:    Σ ${w.totalTokens.toLocaleString()} (${formatCompactTokens(w.totalTokens)}) (${w.dayCount} 天活跃 · ${w.sessionCount} 会话 · ${w.turnCount} 轮 · 缓存 ${w.cacheHitRate}%)`);
  }
  if (usage.grandTotal) {
    const g = usage.grandTotal;
    console.log(`• 历史累计总计:   Σ ${g.totalTokens.toLocaleString()} (${formatCompactTokens(g.totalTokens)}) (${g.dayCount} 天活跃 · ${g.sessionCount} 会话 · ${g.turnCount} 轮 · 缓存 ${g.cacheHitRate}%)`);
  }

  if (day.models && day.models.length > 0) {
    console.log('\n[MODELS] 按模型拆分明细:');
    for (const [idx, m] of day.models.entries()) {
      console.log(
        `  ${idx + 1}. ${m.modelName.padEnd(28, ' ')} Σ ${formatCompactTokens(m.totalTokens).padStart(8, ' ')} (${String(m.sharePct).padStart(5, ' ')}%) | ` +
        `入:${formatCompactTokens(m.inputTokens)} 缓:${formatCompactTokens(m.cacheReadTokens)}(${m.cacheHitRate}%) 出:${formatCompactTokens(m.outputTokens)} | ${m.turnCount}轮/${m.sessionCount}会话`
      );
    }
  } else {
    console.log('\n  (当日暂无模型调用记录)');
  }

  const showDays = Number(options.days || 0);
  if (showDays > 1 && Array.isArray(usage.availableDates)) {
    const datesToShow = usage.availableDates.slice(-showDays).reverse();
    console.log(`\n[RECENT] 最近 ${datesToShow.length} 个有记录日期汇总:`);
    for (const dKey of datesToShow) {
      const dObj = usage.days[dKey];
      if (!dObj) continue;
      const topSummary = (dObj.models || []).slice(0, 3).map(m => `${m.shortLabel} ${formatCompactTokens(m.totalTokens)}`).join(', ');
      console.log(`  • ${dKey}: Σ ${formatCompactTokens(dObj.totalTokens).padStart(8, ' ')} (${dObj.turnCount}轮/${dObj.sessionCount}会话) ${topSummary ? `[${topSummary}]` : ''}`);
    }
  }
  console.log('============================================================');
  return usage;
}

function inspectLive(convIdArg) {
  const convId = convIdArg || parser.findLatestConversationId();
  if (!convId) {
    console.log('[INFO] 未找到本地会话记录。');
    printDailyReport();
    return;
  }
  const t = parser.parseConversationTelemetry(convId);
  if (!t) {
    console.log(`[INFO] 无法解析会话: ${convId}`);
    printDailyReport();
    return;
  }
  console.log('============================================================');
  console.log(`[LIVE] Antigravity 实时遥测快照 (会话: ${t.conversationId})`);
  console.log('============================================================');
  const peakInfo = (t.peakContext > t.currentContext + 10000 || t.compactionCount > 0)
    ? ` [峰值: ${t.peakContext.toLocaleString()}${t.compactionCount > 0 ? `, 已压缩 ${t.compactionCount} 次` : ''}]`
    : '';
  console.log(`• 当前模型:       ${t.modelName}`);
  console.log(`• 上下文总水位:   ${t.currentContext.toLocaleString()} / ${t.contextLimit.toLocaleString()} (${t.contextUsagePct}%)${peakInfo}`);
  console.log(`• 缓存命中率:     ${t.latestCacheHitRate}% (命中 ${t.latestCacheReadTokens.toLocaleString()} | 新增 +${t.latestInputTokens.toLocaleString()})`);
  console.log(`• 最新生成速率:   ${t.latestTokPerSec} tok/s (本步输出 ${t.latestOutputTokens} tok / ${t.latestDurationSec}s)`);
  console.log(`• 会话平均速率:   ${t.avgTokPerSec} tok/s (累计输出 ${t.totalOutputTokens.toLocaleString()} tok)`);
  console.log(`• 耗时拆分:       模型推理 ${t.totalModelSec}s | 工具执行 ${t.totalToolSec}s`);
  if (t.dbMeta) {
    console.log(`• 数据库记录窗口: Request=${t.dbMeta.genMaxContextTokens.toLocaleString()} tok (turn #${t.dbMeta.genIdx}, 状态=${t.dbMeta.state})`);
  }
  if (t.backendPatch && t.backendPatch.patched) {
    console.log(`• 后端 1M 补丁:   [ON] 已生效 (阈值 ${t.backendPatch.contextLimit.toLocaleString()} tok, 规则 1MiB / 131k tok)`);
  }
  console.log('\n[TOP] 吃上下文最多的前 5 步:');
  for (const [idx, c] of t.topConsumers.slice(0, 5).entries()) {
    console.log(`  ${idx + 1}. Step #${c.stepIndex} (+${c.deltaTokens.toLocaleString()} tok) <- ${c.label}`);
  }
  console.log('============================================================');
  printDailyReport();
}

function printUsage() {
  console.log([
    '用法: node cli.js [命令] [选项]',
    '',
    '命令:',
    '  inspect [convId]   查看插件、客户端、后端补丁状态与会话实时遥测 (默认)',
    '  status [convId]    inspect 的别名',
    '  daily              打印每日各模型 Token 消耗统计',
    '  install-plugin     仅部署/更新 agy-hud 全局插件 (Hooks + Telemetry Sidecar)',
    '  install            部署插件并注入客户端 app.asar (HUD 胶囊 + 角色选择器 + 可选中文汉化)',
    '  patch-backend      修补 Go 后端二进制以启用 1M 上下文与规则预算 (默认 512000)',
    '  restore-backend    从备份恢复原版 Go 后端二进制',
    '  patch-swarm        注入或更新 Swarm 协作面板中文补丁 (支持幂等与外部备份)',
    '  verify-swarm       只读校验 Swarm 面板汉化状态 (0=已注入, 2=未注入/漂移, 1=缺失/异常)',
    '  restore-swarm      从外部备份恢复原版 Swarm 面板文件并移除 translator.mjs',
    '  sync-swarm         将目标 Swarm 面板的已汉化修改同步回仓库打包资源',
    '  help               显示此帮助信息',
    '',
    '选项 (顺序无关):',
    '  --path <val>             指定目标安装目录、app.asar 或后端二进制路径',
    '  --target, --swarm-dir <dir>  指定 Swarm 面板目标目录 (swarm_board)',
    '  --backup-dir <dir>       指定 Swarm 面板外部备份目录',
    '  --asset-dir <dir>        指定 Swarm 汉化打包资源目录 (packages/swarm-zh/assets)',
    '  --hud-only               install 时仅注入 HUD 胶囊与角色选择器，跳过中文汉化',
    '  --no-swarm               install 时跳过 Swarm 面板中文补丁',
    '  --dry-run, --check       仅预览 Swarm 补丁/同步/恢复操作，不写入磁盘',
    '  --json                   以 JSON 格式输出 Swarm 命令结果',
    '  --force                  强制重新写入 Swarm 补丁文件',
    '  --context-limit <n>      后端自动压缩阈值 (256001..1048576, 默认 512000)',
    '  --days <n>               daily 命令展示最近 N 天汇总 (正整数, 默认 7)',
    '  --date <YYYY-MM-DD>      daily 命令查看指定日期明细',
    '  -h, --help               显示此帮助信息'
  ].join('\n'));
}

function parseCliArgs(argv) {
  const opts = {
    cmd: null,
    positionals: [],
    customPath: null,
    swarmTargetDir: null,
    swarmBackupDir: null,
    swarmAssetDir: null,
    hudOnly: false,
    noSwarm: false,
    dryRun: false,
    json: false,
    force: false,
    contextLimit: null,
    days: 7,
    date: undefined,
    help: false
  };

  function requireValue(flag, idx) {
    const val = argv[idx + 1];
    if (idx + 1 >= argv.length || !val || val.startsWith('-')) {
      throw new Error(`参数 ${flag} 缺少值`);
    }
    return val;
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--hud-only') {
      opts.hudOnly = true;
    } else if (a === '--no-swarm') {
      opts.noSwarm = true;
    } else if (a === '--dry-run' || a === '--check') {
      opts.dryRun = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--force') {
      opts.force = true;
    } else if (a === '--path') {
      opts.customPath = requireValue('--path', i);
      i++;
    } else if (a === '--target' || a === '--swarm-dir') {
      opts.swarmTargetDir = requireValue(a, i);
      i++;
    } else if (a === '--backup-dir') {
      opts.swarmBackupDir = requireValue('--backup-dir', i);
      i++;
    } else if (a === '--asset-dir') {
      opts.swarmAssetDir = requireValue('--asset-dir', i);
      i++;
    } else if (a === '--context-limit') {
      opts.contextLimit = requireValue('--context-limit', i);
      i++;
    } else if (a === '--days') {
      const raw = requireValue('--days', i);
      i++;
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`参数 --days 必须是正整数，收到: ${raw}`);
      }
      opts.days = parsed;
    } else if (a === '--date') {
      const raw = requireValue('--date', i);
      i++;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        throw new Error(`参数 --date 格式必须为 YYYY-MM-DD，收到: ${raw}`);
      }
      opts.date = raw;
    } else if (a.startsWith('-')) {
      throw new Error(`未知参数: ${a} (使用 --help 查看帮助)`);
    } else if (!opts.cmd) {
      opts.cmd = a;
    } else {
      opts.positionals.push(a);
    }
  }
  opts.cmd = opts.cmd || 'inspect';
  return opts;
}

function resolveInspectBackendTargets(customPath, asarPath, backendPatcher) {
  const bp = backendPatcher || require('./packages/backend-1m/backend-patcher.cjs');
  if (!customPath) return bp.discoverDefaultTargets();
  const resolved = path.resolve(customPath);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile() && !resolved.toLowerCase().endsWith('.asar')) {
    return [resolved];
  }
  const effectiveAsar = asarPath !== undefined ? asarPath : findAsarPath(customPath);
  const binaryNames = process.platform === 'win32'
    ? ['language_server_windows_x64.exe', 'language_server_windows_arm64.exe', 'language_server.exe', 'agy.exe']
    : (process.platform === 'darwin'
      ? ['language_server_macos_arm', 'language_server_macos_arm64', 'language_server_macos_x64', 'language_server_macos', 'language_server', 'agy']
      : ['language_server_linux_x64', 'language_server_linux_arm64', 'language_server_linux_arm', 'language_server', 'agy']);
  const bases = [];
  if (effectiveAsar) {
    const resDir = path.dirname(effectiveAsar);
    bases.push(
      resDir,
      path.dirname(resDir),
      path.join(resDir, 'app'),
      path.join(resDir, 'app.asar.unpacked'),
      path.join(resDir, 'app', 'extensions', 'antigravity'),
      path.join(resDir, 'app.asar.unpacked', 'extensions', 'antigravity'),
      path.join(resDir, 'app', 'extensions', 'agy'),
      path.join(resDir, 'app.asar.unpacked', 'extensions', 'agy')
    );
  }
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    for (const resRoot of [path.join(resolved, 'resources'), path.join(resolved, 'Contents', 'Resources')]) {
      bases.push(
        resRoot,
        path.join(resRoot, 'app'),
        path.join(resRoot, 'app.asar.unpacked'),
        path.join(resRoot, 'app', 'extensions', 'antigravity'),
        path.join(resRoot, 'app.asar.unpacked', 'extensions', 'antigravity'),
        path.join(resRoot, 'app', 'extensions', 'agy'),
        path.join(resRoot, 'app.asar.unpacked', 'extensions', 'agy')
      );
    }
    bases.push(resolved);
  }
  const found = [];
  for (const base of bases) {
    for (const name of binaryNames) {
      for (const candidate of [path.join(base, 'bin', name), path.join(base, name)]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile() && !found.includes(candidate)) {
          found.push(candidate);
        }
      }
    }
  }
  return found;
}

module.exports = {
  getCandidateAsarPaths,
  findAsarPath,
  resolveInspectBackendTargets,
  parseCliArgs,
  installPlugin,
  cleanupLegacyTelemetrySnapshots,
  getHudBundleScript,
  getMainIpcScript,
  isAsarHudPatched,
  patchClientAsar,
  printDailyReport,
  HUD_MARKER_START,
  HUD_MARKER_END
};

if (require.main === module) {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[ERR] ${err.message}`);
    process.exit(1);
  }

  if (opts.help || opts.cmd === 'help') {
    printUsage();
    process.exit(0);
  }

  const cmd = opts.cmd;
  const backendPatcher = require('./packages/backend-1m/backend-patcher.cjs');
  const buildSwarmOpts = (o, extra = {}) => ({
    targetDir: o.swarmTargetDir || extra.fallbackTarget || undefined,
    backupDir: o.swarmBackupDir || undefined,
    assetDir: o.swarmAssetDir || undefined,
    dryRun: o.dryRun,
    force: o.force,
    ...extra
  });

  if (cmd === 'install-plugin') {
    installPlugin();
  } else if (cmd === 'install') {
    installPlugin();
    try {
      patchClientAsar(opts.customPath, { hudOnly: opts.hudOnly });
    } catch (err) {
      console.error(`[ERR] 客户端补丁失败: ${err.message}`);
      process.exit(1);
    }
    if (!opts.hudOnly && !opts.noSwarm) {
      try {
        const swarmPatcher = require('./packages/swarm-zh/swarm-zh-patch.cjs');
        const swarmRes = swarmPatcher.patch(buildSwarmOpts(opts, { allowMissing: true }));
        if (swarmRes.status === 'skippedMissing') {
          console.log(`[INFO] [3/3] 未发现 Swarm 面板目录 (${swarmRes.targetDir})，已跳过 Swarm 汉化补丁`);
        } else if (swarmRes.status === 'alreadyPatched') {
          console.log(`[OK] [3/3] Swarm 面板中文补丁已是最新 (${swarmRes.targetDir})`);
        } else if (swarmRes.status === 'dryRun') {
          const planned = Array.isArray(swarmRes.plannedUpdates) ? swarmRes.plannedUpdates : [];
          console.log(`[DRY-RUN] [3/3] 计划应用 Swarm 面板中文补丁 (${planned.length} 个文件): ${planned.join(', ') || '(无)'}`);
        } else {
          const updated = Array.isArray(swarmRes.updatedFiles) ? swarmRes.updatedFiles : [];
          console.log(`[OK] [3/3] Swarm 面板中文补丁已应用 (更新 ${updated.length} 个文件)`);
        }
      } catch (err) {
        console.error(`[ERR] Swarm 面板补丁失败: ${err.message}`);
        process.exit(1);
      }
    }
  } else if (cmd === 'patch-swarm' || cmd === 'verify-swarm' || cmd === 'restore-swarm' || cmd === 'sync-swarm') {
    const swarmPatcher = require('./packages/swarm-zh/swarm-zh-patch.cjs');
    const swarmOpts = buildSwarmOpts(opts, { fallbackTarget: opts.customPath });
    try {
      if (cmd === 'verify-swarm') {
        const res = swarmPatcher.verify(swarmOpts);
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(`[${res.status.toUpperCase()}] ${res.summary}`);
          console.log(`  目标目录: ${res.targetDir}`);
          if (res.changedFiles.length > 0) {
            console.log(`  差异文件: ${res.changedFiles.join(', ')}`);
          }
          console.log(`  外部备份: ${res.hasBackup ? res.targetBackupDir : '暂无完整上游备份'}`);
        }
        process.exit(swarmPatcher.getVerifyExitCode(res));
      } else if (cmd === 'patch-swarm') {
        const res = swarmPatcher.patch(swarmOpts);
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.status === 'alreadyPatched') {
          console.log(`[OK] Swarm 面板已处于最新汉化状态 (${res.targetDir})`);
        } else if (res.status === 'dryRun') {
          console.log(`[DRY-RUN] 计划更新 ${res.plannedUpdates.length} 个文件: ${res.plannedUpdates.join(', ') || '(无)'}`);
        } else {
          console.log(`[OK] Swarm 面板中文补丁完成 (${res.status}): 更新 ${res.updatedFiles.length} 个文件 -> ${res.targetDir}`);
        }
      } else if (cmd === 'sync-swarm') {
        const res = swarmPatcher.sync(swarmOpts);
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.status === 'dryRun') {
          console.log(`[DRY-RUN] 计划同步 ${res.updatedFiles.length} 个文件: ${res.updatedFiles.join(', ') || '(无)'}`);
        } else if (res.status === 'upToDate') {
          console.log(`[OK] 仓库内 packages/swarm-zh/assets 已与目标一致 (${res.assetDir})`);
        } else {
          console.log(`[OK] 已同步 ${res.updatedFiles.length} 个 Swarm 汉化文件到 ${res.assetDir}: ${res.updatedFiles.join(', ')}`);
        }
      } else if (cmd === 'restore-swarm') {
        const res = swarmPatcher.restore(swarmOpts);
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.status === 'dryRun') {
          console.log(`[DRY-RUN] 计划恢复 ${res.restoredFiles.length} 个文件，移除: ${res.removedFiles.join(', ') || '(无)'}`);
        } else {
          console.log(`[OK] 已恢复原版 Swarm 面板 (${res.restoredFiles.length} 个文件): ${res.targetDir}`);
        }
      }
    } catch (err) {
      if (opts.json) {
        console.log(JSON.stringify({ status: 'error', error: err.message }, null, 2));
      } else {
        console.error(`[ERR] Swarm 操作失败 (${cmd}): ${err.message}`);
      }
      process.exit(1);
    }
  } else if (cmd === 'patch-backend' || cmd === 'restore-backend') {
    try {
      const contextLimit = opts.contextLimit !== null
        ? backendPatcher.parseContextLimit(opts.contextLimit)
        : backendPatcher.DEFAULT_CONTEXT_LIMIT;
      let targets;
      if (!opts.customPath) {
        targets = backendPatcher.discoverDefaultTargets();
      } else {
        const resolvedCustom = path.resolve(opts.customPath);
        if ((fs.existsSync(resolvedCustom) && fs.statSync(resolvedCustom).isDirectory()) || resolvedCustom.toLowerCase().endsWith('.asar')) {
          targets = resolveInspectBackendTargets(opts.customPath, undefined, backendPatcher);
        } else {
          targets = [resolvedCustom];
        }
      }
      if (targets.length === 0) {
        console.error('[ERR] 未发现可处理的后端二进制 (language_server / agy)，可使用 --path <可执行文件路径> 手动指定。');
        process.exit(1);
      }
      for (const t of targets) {
        if (cmd === 'restore-backend') {
          const res = backendPatcher.restoreTarget(t);
          console.log(`[OK] 已恢复原版后端: ${res.path} (${res.restored_sha256.slice(0, 16)}..)`);
        } else {
          const res = backendPatcher.patchTarget(t, { contextLimit });
          console.log(`[OK] 后端 1M 补丁完成 (${res.status}): ${res.path} | 阈值=${res.context_limit.toLocaleString()} tokens`);
        }
      }
      if (cmd === 'patch-backend') {
        backendPatcher.pruneOldBackups(backendPatcher.DEFAULT_BACKUP_DIR, targets);
      }
    } catch (err) {
      console.error(`[ERR] 后端操作失败: ${err.message}`);
      process.exit(1);
    }
  } else if (cmd === 'daily') {
    printDailyReport({ days: opts.days, date: opts.date });
  } else if (cmd === 'inspect' || cmd === 'status') {
    const asarPath = findAsarPath(opts.customPath);
    const pluginInstalled = fs.existsSync(path.join(getGlobalPluginTargetDir(), 'plugin.json'));
    const patchHint = process.platform === 'win32' ? 'patch.bat' : 'node cli.js install';
    console.log(`• 官方插件状态 (agy-hud):   ${pluginInstalled ? '[ON] 已安装' : '[OFF] 未安装'}`);
    console.log(`• 客户端输入框 HUD 补丁:    ${isAsarHudPatched(asarPath) ? '[ON] 已注入' : `[OFF] 未注入 (退出客户端后运行 ${patchHint} 即可注入)`}`);
    try {
      const swarmPatcher = require('./packages/swarm-zh/swarm-zh-patch.cjs');
      const sInfo = swarmPatcher.verify(buildSwarmOpts(opts));
      let swarmBadge;
      if (sInfo.status === 'patched') {
        swarmBadge = '[ON] 已注入 (7/7 文件校验通过)';
      } else if (sInfo.status === 'missing') {
        swarmBadge = '[INFO] 未发现 Swarm 面板目录';
      } else if (sInfo.status === 'unpatched') {
        swarmBadge = '[OFF] 未注入 (运行 node cli.js patch-swarm 即可注入)';
      } else if (sInfo.status === 'drifted') {
        swarmBadge = `[WARN] 检测到本地汉化变更 (${sInfo.driftedFiles.length} 个文件与包不一致，可运行 sync-swarm 或 patch-swarm)`;
      } else if (sInfo.status === 'partial') {
        swarmBadge = `[WARN] 部分被更新覆盖/缺失 (${sInfo.changedFiles.length} 个文件待处理，运行 patch-swarm 修复)`;
      } else {
        swarmBadge = `[WARN] 资源校验异常: ${sInfo.assetsError || sInfo.status}`;
      }
      console.log(`• Swarm 面板中文补丁:       ${swarmBadge}`);
    } catch (err) {
      console.log(`• Swarm 面板中文补丁:       [WARN] 检查失败: ${err.message}`);
    }
    const targets = resolveInspectBackendTargets(opts.customPath, asarPath, backendPatcher);
    if (targets.length === 0) {
      console.log('• 后端 1M 上下文补丁:       [WARN] 未发现后端二进制 (language_server / agy)');
    }
    for (const t of targets) {
      try {
        const bInfo = backendPatcher.analyzeBinary(t);
        const badge = bInfo.status === 'ALREADY_PATCHED'
          ? `[ON] 已打补丁 (阈值 ${bInfo.context_limit.toLocaleString()} tok, 宿主 ${bInfo.functions.trampolineHost.symbol.split('.').pop()})`
          : `[OFF] 未打补丁 (可打补丁 -> 默认 ${bInfo.context_limit.toLocaleString()} tok)`;
        console.log(`• 后端 1M 上下文补丁 (${path.basename(t)}): ${badge}`);
      } catch (err) {
        console.log(`• 后端 1M 上下文补丁 (${path.basename(t)}): [WARN] ${err.message}`);
      }
    }
    const convArg = opts.positionals.find(a => /^[0-9a-f-]{36}$/i.test(a));
    inspectLive(convArg);
  } else {
    console.error(`[ERR] 未知命令: ${cmd} (使用 --help 查看可用命令)`);
    process.exit(1);
  }
}
