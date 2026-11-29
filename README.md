# Antigravity HUD & Client Enhancement Suite

[![CI](https://github.com/pingforya/antigravity-hud/actions/workflows/ci.yml/badge.svg)](https://github.com/pingforya/antigravity-hud/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/pingforya/antigravity-hud)](https://github.com/pingforya/antigravity-hud/releases) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**简体中文** | [English](./README_EN.md)

Antigravity 客户端全链路遥测 HUD（顶部 Token 统计胶囊 + 输入框底栏上下文水位胶囊）、思考链监控侧边栏、新聊天角色切换器、客户端内存自动释放补丁、Swarm 协作面板离线中文补丁、Go 后端 1M 上下文补丁引擎与可选 [antigravity-chinese](https://github.com/yiheng8023/antigravity-chinese) 汉化协同工具链。

## 界面预览

### HUD 全局遥测与上下文水位胶囊
![HUD 全局遥测与上下文水位胶囊](docs/images/hud-overview.png)
*顶部多维度 Token 统计浮层、输入框底栏实时上下文水位胶囊与新聊天角色切换器*

### 辅助侧边栏遥测与思考链面板
![辅助侧边栏遥测与思考链面板](docs/images/sidecar-thinking.png)
*辅助侧边栏实时遥测、步骤耗时拆分与完整思考链监控面板*

### Swarm 协作面板离线简体中文界面
![Swarm 协作面板离线简体中文界面](docs/images/swarm-zh-board.png)
*Swarm 多代理协作面板 100% 离线简体中文本地化界面*

---

## 核心特性

### 1. 窗口顶部 Token 统计胶囊 (Topbar Telemetry Capsule)
- **实时多维度汇总**：在客户端顶部居中胶囊实时展示 **今日 / 近 7 天 / 近 28 天 / 历史累计** 的 Token 消耗排行（按模型拆分、含缓存命中率、主会话与子代理拆分）。
- **低开销按需刷新**：通过主进程 IPC 按需读取本地会话日志与 SQLite 元数据，不占用渲染进程轮询带宽。

### 2. 输入框底栏 HUD 胶囊与新聊天角色选择器 (`packages/hud/`)
- **Position A 内嵌胶囊** (`.agy-composer-footer`)：内嵌显示当前会话上下文水位（`currentContext / contextLimit` 与百分比）、缓存命中率、最新生成速率 (`tok/s`)、模型推理 vs 工具执行耗时拆分以及压缩次数提示。
- **按会话独立的角色切换** (`packages/hud/runtime/new-chat-persona.js` + `persona-mode.cjs`)：
  - 在新聊天输入框提供原生风格胶囊选择器（支持 `哈基米` / `正常助手`），通过 `StartCascade` 请求/响应双向绑定与 Turn-0 队列票据机制，确保多窗口并发创建新聊天时互不串台，且严格隔离 Worker 子代理与关联 Side-Question 会话。

### 3. 辅助侧边栏遥测与思考链面板 (`packages/hud/plugin/`)
- **独立插件即可运行**：`packages/hud/plugin` 部署至 `~/.gemini/config/plugins/agy-hud` 后，无需修改客户端 `app.asar` 即可通过 `hooks.json` (`PreInvocation` / `PostInvocation` / `Stop`) 记录毫秒级步骤耗时，并在 Sidecar Web UI (`ui.html`) 中查看上下文水位、Top 消耗步骤排行与完整思考链（Thinking Chain）。
- **轻量化短连接轮询**：采用 `/api/hud/live` + `ETag` (`304 Not Modified`) + 页面隐藏自动暂停机制，避免 `EventSource` 长连接耗尽浏览器同源连接池。

### 4. 极速内存 ASAR 补丁与内存自动释放 (`packages/asar-patcher/`)
- **毫秒级零解包重打包 (`fast-patch.cjs`)**：直接解析 Chromium Pickle 头部并在内存中重写目标文件与 SHA-256 块完整性校验，完整保留 `app.asar.unpacked` 布局，维护纯净基准 `app.asar.bak`，支持原子替换与失败自动回滚。
- **客户端内存自动释放 (`memory-patch.cjs`)**：自动注入 Go 后端软内存回收默认阈值（`GOMEMLIMIT=512MiB`、`GOGC=50`），启动完成后关闭 Splash 遮罩渲染进程，并对后台隐藏浏览器标签页实施双层限时休眠与回收（保护活跃 Agent 步骤标签页）。
- **上游安全信任门控 (`bg-sync-i18n.cjs`)**：可选配合 `antigravity-chinese` 仓库注入汉化词库，且仅在本地 `HEAD` 与用户显式确认 (`--apply <sha>`) 的 `approvedHead` 一致时才加载上游脚本，否则自动回退到内置本地替换规则。

### 5. Swarm 协作面板离线简体中文补丁 (`packages/swarm-zh/`)
- **100% 离线零密钥消耗**：直接汉化 Antigravity 内置 `swarm_board` Sidecar 面板（概览、看板、成员、关系图、原始数据页签及状态提示/筛选/回放/工具栏），内置 Tier-1 确定性协议标签与活动描述汉化（`[done]` → `[已完成]`、`[stall]` → `[停滞告警]` 等）。
- **可校验、可同步、可无损还原**：使用 `packages/swarm-zh/assets/manifest.json` 校验全部 7 个受管文件 SHA-256，支持客户端更新覆盖后的自动检测与重打补丁（`patch-swarm` / `verify-swarm` / `sync-swarm` / `restore-swarm`），外部备份存放在 `~/.gemini/agy-patches/swarm-zh`。

### 6. Go 后端 1M 上下文与规则预算补丁 (`packages/backend-1m/`)
- **纯 Node.js Go `pclntab` 动态定位 (`backend-patcher.cjs`)**：支持 Windows PE (`x86_64` / `arm64`)、Linux ELF (`x86_64` / `arm64`)、macOS Mach-O (`arm64`) 的 `language_server` / `agy` 二进制。
- **动态跳板注入**：将默认 `256,000` tokens 自动压缩阈值提升至自定义水位（默认 `512,000`，可选 `734,000` 或 `256,001..1,048,576`），同时将单条规则文件字节上限由 `24 KB` 提升至 `1 MiB` (`1,048,576` bytes)，规则与自定义配置总预算由 `20,000` 提升至 `131,072` tokens。
- **可逆备份**：首次打补丁前自动在 `~/.gemini/agy-patches` 生成原版校验备份与清单，支持一键无损恢复 (`restore-backend`)。

---

## 目录结构

```text
antigravity/
├── cli.js                                 # 统一命令行总入口 (调度四个子项目模块)
├── patch.ps1 / patch.bat                  # Windows 一键交互式修复入口 (进程检测/更新等待/前后端补丁)
├── packages/
│   ├── hud/                               # [1] HUD 遥测胶囊 + 思考链侧边栏 + 角色切换器
│   │   ├── index.cjs                      #     插件部署、ASAR 路径探测与 preload/IPC 注入拼装
│   │   ├── runtime/                       #     注入渲染进程的 hud-runtime.js 与 new-chat-persona.js
│   │   ├── plugin/                        #     全局插件包 agy-hud (plugin.json / hooks.json / scripts / sidecars)
│   │   └── test/                          #     HUD、角色切换与 Sidecar 服务测试套件
│   ├── asar-patcher/                      # [2] 客户端 app.asar 内存补丁引擎 + 内存释放 + 汉化同步
│   │   ├── fast-patch.cjs                 #     内存级 ASAR 打包引擎与完整性终检
│   │   ├── memory-patch.cjs               #     Go 软内存上限与隐藏浏览器标签页限时回收补丁
│   │   ├── bg-sync-i18n.cjs               #     上游 antigravity-chinese 只读 fetch 检查与 SHA 快进
│   │   ├── paths.cjs                      #     共享路径解析 (支持 AGY_CHINESE_ROOT 覆盖)
│   │   └── test/                          #     内存补丁与真实 ASAR dry-run 测试
│   ├── swarm-zh/                          # [3] Swarm 协作面板离线简体中文补丁
│   │   ├── swarm-zh-patch.cjs             #     面板补丁、SHA-256 校验、同步与外部备份恢复引擎
│   │   ├── assets/                        #     manifest.json 与 7 个受管 swarm_board 文件
│   │   └── test/                          #     补丁/翻译/UI 单元测试与 e2e/ Chromium 回归套件
│   └── backend-1m/                        # [4] Go 后端 1M 上下文与规则预算补丁
│       ├── backend-patcher.cjs            #     跨平台 Go pclntab 二进制补丁引擎
│       └── reference/                     #     Python 参考实现 (fix_antigravity_context.py, verify_session.py)
├── docs/images/                           # 界面预览截图资源
├── package.json
├── README.md / README_EN.md
└── LICENSE
```

---

## 环境要求

- **Node.js**：推荐 **Node.js >= 22.5**（内置 `node:sqlite`，用于无锁读取会话 `.db` 元数据与运行完整测试）；基础插件与 ASAR 补丁最低支持 **Node.js >= 18.0.0**。
- **可选上游汉化仓库**（`antigravity-chinese`）：
  - **独立开箱即用**：若本地未克隆 `antigravity-chinese`（或显式传入 `--hud-only`），`cli.js install`、`fast-patch.cjs` 与 `patch.ps1` 会自动以 **纯 HUD + 角色选择器模式** 注入客户端，无需任何外部词库。
  - **一体化汉化协同**：若同级目录存在 `../antigravity-chinese`（兼容 `../1/antigravity-chinese`，或通过 `AGY_CHINESE_ROOT` 指定路径），则自动合并注入中文词库与运行时性能优化补丁。
  - 上游仓库地址：`https://github.com/yiheng8023/antigravity-chinese.git`

---

## 快速开始与 CLI 参考

### Windows 一键修复 (推荐)
双击运行 `patch.bat`，或在 PowerShell 中执行：
```powershell
.\patch.ps1
```
常用参数：
- `-CustomAsarPath <path>`：指定自定义安装目录或 `app.asar` 路径
- `-ContextLimit <tokens>`：直接指定后端自动压缩阈值（如 `512000` / `734000`，范围 `256001..1048576`）
- `-SkipBackendPatch` / `-RestoreBackend`：跳过后端补丁或恢复原版 256K 后端
- `-Force` / `-SkipProcessCheck`：非交互强制关闭客户端或跳过进程检测
- `-ApplyUpdates` / `-NoUpdateCheck`：自动应用待确认上游更新或跳过更新检查

### 跨平台 CLI (`cli.js`)

```bash
# 查看插件、客户端 ASAR、Go 后端状态与最新会话实时遥测
node cli.js inspect
node cli.js inspect <conversation-uuid> --path /path/to/Antigravity

# 查看每日各模型 Token 消耗统计
node cli.js daily
node cli.js daily --days 14 --date 2026-11-05

# 仅部署/更新独立插件 (Hooks + Sidecar 面板，不修改客户端 app.asar)
node cli.js install-plugin

# 部署插件并注入客户端 app.asar (需先关闭 Antigravity 客户端)
node cli.js install
node cli.js install --hud-only
node cli.js install --path /path/to/Antigravity

# 修补 / 校验 / 同步 / 恢复 Swarm 协作面板中文补丁
node cli.js verify-swarm --json
node cli.js patch-swarm
node cli.js sync-swarm
node cli.js restore-swarm
node packages/asar-patcher/fast-patch.cjs --swarm-only

# 修补 / 恢复 Go 后端 1M 上下文与规则预算 (Windows / macOS / Linux)
node cli.js patch-backend --context-limit 512000
node cli.js patch-backend --path /path/to/language_server --context-limit 734000
node cli.js restore-backend

# 查看完整帮助
node cli.js --help
```

也可以通过 `npm scripts` 调用：
```bash
npm run inspect
npm run daily
npm run install-plugin
npm run install-all
npm run patch-swarm
npm run verify-swarm
npm run sync-swarm
npm run restore-swarm
npm run patch-backend
npm run restore-backend
```

---

## 环境变量说明

| 环境变量 | 作用 | 默认值 |
| --- | --- | --- |
| `AGY_CHINESE_ROOT` | 指定可选 `antigravity-chinese` 仓库本地路径 | 自动探测 `../antigravity-chinese` 或 `../1/antigravity-chinese` |
| `AGY_HUD_PLUGIN_DIR` | 指定全局插件部署与主进程热重载读取目录 | `~/.gemini/config/plugins/agy-hud` |
| `AGY_HUD_DATA_DIR` | 指定计时日志 (`timing_*.jsonl`) 与角色状态 (`persona_*.json`) 目录 | `~/.gemini/antigravity/sidecar_data/agy-hud/telemetry/data` |
| `AGY_BRAIN_DIR` | 指定 Antigravity 会话日志 (`brain/`) 根目录 | `~/.gemini/antigravity/brain` |
| `AGY_HUD_MEMORY_FILE` | 覆盖 `hakimi-memory` 提示词读取文件路径 | 插件目录下 `assets/hakimi-memory.local.md` 或 `hakimi-memory.md` |
| `AGY_HUD_DEFAULT_PERSONA` | 覆盖新聊天与未标记历史聊天的默认角色 (`hakimi` 或 `normal`，前后端全链路同步) | `hakimi` |
| `AGY_HUD_SIDECAR_TOKEN` | 自定义独立模式下的 Sidecar API 鉴权令牌（宿主内默认复用 `ANTIGRAVITY_SIDECAR_UI_TOKEN` 保护写操作） | 空（由宿主网关保护） |

---

## 安全与隐私模型

1. **纯本地回环 Sidecar (`127.0.0.1`)**：`server.mjs` 仅绑定系统分配的随机回环端口（不再监听固定端口），严格校验 `Host` 头防 DNS 重绑定攻击，不发送任何 `Access-Control-Allow-Origin` CORS 头。
2. **认证令牌与写保护**：Sidecar API 读取与修改请求需携带启动时生成的随机令牌 (`X-Sidecar-Token`) 与显式请求头 (`X-AGY-Persona: 1`)，并校验 `conversationId` 为合法 UUID（防止路径穿越）。
3. **进程内仅走 Electron IPC**：客户端内嵌 HUD (`hud-runtime.js` / `new-chat-persona.js`) 仅通过 `ipcRenderer.invoke('agy-hud:*')` 与主进程通信，主进程校验发送方 (`isTrustedTopSender`)，拒绝来自 `<webview>` 或非主帧的请求。
4. **不在磁盘冗余落盘思考链**：`hud-hook.cjs` 仅记录轻量毫秒级时间戳事件，不再将完整思考链副本写入 `live_telemetry.json` 或 `conv_*.json`。
5. **本地覆盖文件隔离**：`packages/hud/plugin/assets/hakimi-memory.local.md` 已被 `.gitignore` 忽略，且 `cli.js install-plugin` 在同步插件时会自动保留已存在的 `.local.md` 个人配置。

---

## 测试

安装开发依赖（`jsdom`、`@electron/asar`）并运行完整测试套件（包含 HUD/角色单测、内存释放补丁单测及 Swarm 补丁/翻译/UI 单测；在无本地 Antigravity 客户端或 `app.asar.bak` 的 CI 环境中，宿主相关项会自动 `[SKIP]` 并保持零失败）：

```bash
npm install
npm test
```

也可以单独运行 Swarm 实机 Chromium E2E 回归测试（148 项）：

```bash
npm run test:e2e-swarm
```

---

## 许可证

[MIT](./LICENSE) - Copyright (c) 2026 Antigravity Community
