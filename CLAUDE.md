# CLAUDE.md

面向在本仓库（portunnel）工作的 AI 编码助手的项目说明。

## 项目是什么

跨平台桌面应用，管理 SSH 本地端口转发（`ssh -L` 隧道）。基于 **Tauri 2 + React 19 + TypeScript** 前端、**Rust + Tokio + [russh](https://github.com/Eugeny/russh)**（纯 Rust SSH 实现）后端。不依赖系统 `ssh` 客户端，所有连接、认证、转发都是自己用 `russh` 实现的。

## 目录结构

```
src/                        前端（React + TS）
  App.tsx                   顶层状态、事件监听、错误/成功气泡（banner）系统、筛选/浮层/快捷键
  api.ts                    对 Tauri invoke/listen 的类型化封装，前后端事件/命令的唯一入口
  types.ts                  与 Rust model.rs 手动保持同步的 TS 类型
  updater.ts                useUpdater：更新检查编排（启动延迟 + 每 24h 定时 + 手动）、确认制下载安装状态机（见 docs/planning/提案-自动更新.md）
  platform.ts               前端平台检测（UA 判断，供安装放行指引/快捷键修饰键使用）
  i18n.ts                   i18next 初始化、applyLanguage、Msg 渲染
  lib/
    prefs.ts                theme/view 偏好读写与应用（portunnel.theme / portunnel.view）
    labels.ts               标签规范化（与 Rust normalize_labels 等价）与稳定色相哈希
    filtering.ts            搜索/状态/标签筛选、排序、分组、健康条纯函数（两视图共用）
    forwards.ts             转发规则摘要（最多 2 条 +N）与端口/目标文案
    trayHealth.ts            托盘悬停提示文案与健康计数：把后端的健康计数翻成文字，`tallyTunnels` 只用于启动初值
    trayMenu.ts              托盘菜单描述的统一同步入口：按语言/健康/更新状态生成整份菜单，去重后整体重建或只更新悬停
    themePreview.ts         主题预览示意色（唯一允许颜色字面量的前端模块）
  styles/
    tokens.css              明暗两套语义 token + color-scheme（组件不得内联颜色）
    base.css                reset、焦点、滚动条、reduced motion
    components.css          外壳/工具栏/表格/卡片/组头/弹层/设置页 class
  components/
    Header.tsx              54px 顶栏（品牌 / 更多 / 设置 / 新增）
    MoreMenu.tsx            导出/导入菜单
    Toolbar.tsx             搜索、状态 chips、标签筛选、展开/折叠、视图切换
    SelectedLabelsBar.tsx   已选标签条 + AND/ANY + 清除
    StatusBar.tsx           30px 状态栏（项目/隧道/已连接 + 快捷键提示）
    TunnelWorkspace.tsx     筛选/分组/折叠/拖拽/批量编排（浮层状态在 App）
    TunnelTable.tsx         列表视图（吸顶表头 + 项目组行）
    TunnelCards.tsx         卡片视图网格
    TunnelCard.tsx          单卡（状态点/名称/环境/路由/标签/底部操作）
    ProjectGroupHeader.tsx  两视图共用组头（拖拽/折叠/汇总/健康条/批量）
    LabelChip.tsx           标签 chip（色点 + 名称，可选删除）
    LabelEditor.tsx         编辑器标签输入（chips/建议/IME/上限）
    LabelFilterPopover.tsx  252px 标签筛选弹层
    RowMenu.tsx             列表/卡片共用 ⋯ 菜单（重连/编辑/删除二次确认）
    FloatingLayer.tsx       App 级浮层容器（定位夹取、外部点击/Esc/滚动关闭）
    ResultBar.tsx           筛选结果条 + 全部连接/断开
    StateDot.tsx            状态点（形状 + 颜色 + aria 文本）
    EmptyState.tsx          空状态（含公钥提示）
    Overlay.tsx             通用遮罩（编辑器/密码弹窗共用）
    Icon.tsx                内联 SVG 图标集
    TunnelEditor.tsx        新增/编辑隧道弹窗（表单/粘贴命令、标签）
    PasswordModal.tsx       密码/用户名输入弹窗，公钥选择与上传
    UpdateBar.tsx           发现新版本时的蓝色提示条
    InstallGuide.tsx        安装放行指引（按平台显示）
    SettingsModal.tsx       已删除（被 settings/SettingsPage.tsx 取代）
    UploadKeyModal.tsx      已废弃（手动上传公钥流程），仅保留占位注释
    settings/
      SettingsPage.tsx      整页设置壳（吸顶头 + 176px 导航 + 六分区）
      AppearanceSection.tsx 主题三卡
      ListSection.tsx       默认视图两卡
      LanguageSection.tsx   语言三选
      ShortcutsSection.tsx  快捷键表 + 关闭行为说明
      UpdateSection.tsx     版本/检查更新/安装指引折叠
      AdvancedSection.tsx   数据目录/恢复默认/公钥说明
      CopyField.tsx         复制路径 + 失败选中回退

src-tauri/src/               后端（Rust）
  lib.rs                     Tauri 入口：托盘菜单组装与事件分发、macOS 应用菜单、窗口事件（关闭→轻量模式/最小化隐藏）、启动方式分流、单实例/自启插件注册（仅正式构建）、command 注册
  lightweight.rs             窗口可见性与应用栏图标的唯一管理者（轻量模式状态机、托盘「轻量模式」项同步、全屏延迟隐藏）
  tray_menu.rs               托盘可原位更新的菜单项句柄容器（TrayMenuItems：轻量模式/全部断开）与 ✓ 前缀工具
  startup.rs                 登录时启动与启动方式判定：自启标记、正式构建的登记查询/切换/刷新；设置页通过命令查询与切换状态
  tray_status.rs             托盘状态镜像：四态聚合、角标图标运行时合成与切换、「全部断开」置灰同步（见下方"托盘状态镜像"）
  commands.rs                 #[tauri::command] 入口，前端 invoke 的对应实现，薄封装、委托给 manager/tunnel
  manager.rs                  TunnelManager：隧道生命周期（start/stop/reconnect）、运行时 handle 表、状态表
  tunnel.rs                   核心：连接、两阶段认证、端口转发、断线重连的状态机（见下方"认证与连接状态机"）
  parser.rs                   把一条 `ssh ...` 命令行解析成 TunnelConfig（不支持 -J，只支持单跳 -L）
  model.rs                    Rust 侧数据结构（TunnelConfig/TunnelState/...），需与 src/types.ts 手动保持一致
  store.rs                    本地持久化（Linux `~/.config/portunnel/`、macOS `~/Library/Application Support/portunnel/`、Windows `%APPDATA%\portunnel/`；启动时一次性从旧版数据目录复制迁移，旧目录保留）+ 系统钥匙串读写（密码、记住的目标主机用户名）
  probe.rs                    探测本机端口是否已被（本应用或外部）健康的隧道占用
```

## 常用命令

```bash
npm install            # 装前端依赖
npm run tauri dev      # 开发模式（前端热重载 + Rust 后端）
npm run build           # 仅前端：tsc 类型检查 + vite build
npm test                # Vitest 纯函数测试（labels/filtering/forwards）
npm run check:i18n      # zh/en key 对齐 + Msg 变体对齐
npm run tauri build     # 出当前平台安装包，产物在 src-tauri/target/release/bundle/

cd src-tauri
cargo build             # 仅编译 Rust 后端
cargo test               # 跑 parser.rs 的解析单测
cargo clippy --lib       # lint（manager.rs/parser.rs 有几条历史遗留的风格警告，属已知项，不必顺手修）
```

改完前端 **务必** 跑 `npx tsc --noEmit`（或 `npm run build`）；改完 Rust **务必** 跑 `cargo build`（关注新增警告，`tunnel.rs` 应保持零警告）。涉及标签/筛选/排序时同时跑 `npm test`。

## 认证与连接状态机（`tunnel.rs`，改这部分前务必通读）

每条隧道由 `run_tunnel` 驱动一个 `Connecting → (Connected | Failed | Reconnecting)` 循环，真正的连接工作在 `connect_and_forward` → `establish_session` 里：

1. **跳板机认证分两阶段、各用独立的 SSH 连接**：阶段一只试本地私钥（`~/.ssh/id_ed25519` 等，或 `-i` 指定的），阶段二换一条全新连接再走密码 / `keyboard-interactive`。**不要合并成一条连接**——某些服务器（尤其是 AD/Kerberos 环境）`MaxAuthTries` 很低，公钥的多签名哈希重试（见 `try_publickey_auth`）会把认证次数在密码认证轮到之前就耗尽，导致服务器直接断连、被误判为"密码错误"。这是本项目修过的一个真实 bug，回归请参考 `try_password_or_kbi` / `connect_jump_host` 的注释。
2. **目标为 `:22` 的转发会做二级登录校验**（`setup_second_layer`）：转发通常意味着"转发过去后还要再 ssh 一次"，所以连接时就顺带验证目标机能不能登录，而不是等用户手动连接失败才发现。同样是"先公钥（记住的用户名或从跳板机用户名推导）、失败再密码提示"的两阶段模式，原因同上。
3. **建连+认证整个过程可被 `Stop`/`Reconnect` 随时打断**：`establish_session` 的 future 与 `control_rx.recv()` 用 `tokio::select!` 竞速。这是因为密码提示最长等 5 分钟、TCP 连接也可能长时间挂起，如果不竞速，用户在"连接中"黄灯阶段点断开会没有任何效果（真实修过的 bug）。**改这块逻辑时不要把生成端口监听任务（`tokio::spawn` 那些）纳入竞速区间**，否则取消时会造成任务泄漏。
4. `connect_jump_host` 对 TCP+SSH 握手有 15 秒超时（`JUMP_CONNECT_TIMEOUT`），避免跳板机不可达时永远卡在黄灯。
5. 认证失败（`ConnectError::Fatal`）= 红灯、不重连；网络类错误（`ConnectError::Retriable`）= 走退避重连。新增错误路径时注意选对这两者，选错会导致"密码错误"却无限重试，或者"网络抖动"却直接判死。
6. `PasswordModal` 的"取消"按钮语义是**放弃本次连接并断开**（调用 `disconnectTunnel`），不是单纯关闭弹窗——否则后端还在原地等密码（最长 5 分钟），隧道会卡成一个看起来没反应的黄灯僵尸。新增任何"取消/关闭"密码类弹窗的地方，都要接入断开而不是只隐藏 UI。

## 前端反馈约定（`App.tsx` 的 banner 系统）

- 所有用户可感知的失败必须通过 `notify("error"/"warn", msg)` 弹出**顶部常驻提示条**，只能点 ✕ 关闭，不会自动消失。`success` / `info` 级几秒后自动消失。多条堆叠，不互相覆盖。`info` 只存在于前端（后端 `NoticePayload.level` 仍为 success/warn/error），用于 ⌘Q 防误触提示等非错误场景。
- `App.tsx` 里还监听了隧道状态从非 Failed → Failed 的跳变，自动弹一条错误 banner（隧道名 + 原因），这是为了覆盖"密码输错/认证失败"这类后端异步才知道结果的场景——新增任何会导致隧道 `Failed` 的后端错误路径，不需要额外前端改动就会自动弹出。
- 新增任何可能失败的操作（IPC 调用、表单校验之外的东西）时，记得接入 `notify`，不要只是 `console.error` 或静默失败。

## 发布 / 版本号

> ⚠️ **合并 PR / 推送到 `main` 完全不会触发发布！** `.github/workflows/release.yml` 只在 `push: tags: 'v*'` 时才会跑。**打 tag 是发布流程里唯一不能忘的一步**——历史上真实发生过：PR 合并进 `main` 后没人记得打 tag，导致 GitHub Actions 从未运行、Releases 页面只留了个永远没人点 Publish 的旧草稿。**只要涉及"合并 PR / 版本升级"，无论用户有没有在这次对话里明确提到"打 tag"，都要主动打 tag 并推送**，或者至少主动提醒用户"要不要现在打 tag 发布"——不要默认合并完就算完事。

版本号存在 **4 个地方**，升级时必须同时改（否则安装包版本号和 tag 对不上）：

1. `package.json`（可用 `npm version <major|minor|patch> --no-git-tag-version` 一次性改好 package.json + package-lock.json）
2. `package-lock.json`（如果没用上面的命令，需要手动同步两处 `"version"`）
3. `src-tauri/Cargo.toml` 的 `version = "..."`
4. `src-tauri/tauri.conf.json` 的 `"version": "..."`

改完 `Cargo.toml` 后跑一次 `cargo build`，让 `Cargo.lock` 里 `name = "portunnel"` 对应的 `version` 自动同步。

### 完整发布流程（按顺序，最后一步不能省）

1. 改 4 处版本号（见上）。
2. 提交、push 分支、开 PR（`gh pr create`）。
3. PR 合并进 `main`（`gh pr merge` 或用户在 GitHub 上手动合并）。
4. 本地 `git checkout main && git pull`，确认 `main` 已包含合并后的提交。
5. **`git tag vX.Y.Z && git push origin vX.Y.Z`** ← 真正触发发布的唯一步骤，tag 版本号要和第 1 步的 4 处版本号一致。
6. GitHub Actions 在 macOS（arm64 + x64）/ Windows / Linux 上构建，产物自动进一个**草稿** Release（`gh run view <run-id>` 或 Actions 页面看进度）。
7. 人工去 [Releases 页面](https://github.com/liuziyuan/portunnel/releases) 确认草稿内容后点 **Publish**，才算真正对外发布。workflow 不会自动帮你点这一步。

### 应用内自动更新（v2.1.0 起）

应用内置更新通道（tauri-plugin-updater，更新源 `https://github.com/liuziyuan/portunnel/releases/latest/download/latest.json`，方案见 `docs/planning/提案-自动更新.md`），发布时注意三件事：

1. **Publish 是应用内更新对用户生效的前提**：draft Release 的资产（含 latest.json）需鉴权才能访问，不 Publish 老用户永远检查不到更新。而 GitHub 的 `releases/latest/download` 只指向最新 **published** release——忘 Publish = 更新通道整体停摆。
2. **版本三方一致**：tag、4 处版本号、latest.json 里的 version 必须一致（updater 按此对比），不一致会导致所有用户"永远提示升级"或"永不提示"。Publish 后 `curl -sL` 拉一次 latest.json 肉眼核对 version 与 4 个 platform 条目（darwin-aarch64 / darwin-x86_64 / windows-x86_64 / linux-x86_64，**每个都要有对应 .sig**，漏一个就有一类用户永远更新失败）。
3. **签名私钥是更新通道的命根子**：`~/.tauri/portunnel.key`（GitHub Secret `TAURI_SIGNING_PRIVATE_KEY`，密码为空）。丢失后无法再签任何新版本、更新通道永久断绝，**GitHub Secrets 不算备份**。已有备份：macOS 登录钥匙串（服务名 `portunnel-updater-signing-key`，2026-12-10 存入并逐字节校验一致）；若原文件丢失，恢复命令：`printf '%s' "$(security find-generic-password -s portunnel-updater-signing-key -w)" > ~/.tauri/portunnel.key`。核对草稿 Release 时确认各平台更新产物（`.app.tar.gz.sig` / NSIS zip `.sig` / AppImage `.sig`）齐全。

## 主题、视图与快捷键

- 所有颜色只允许出现在 `src/styles/tokens.css`（token 定义）和 `src/lib/themePreview.ts`（主题预览示意色）。组件/CSS 内不得写颜色字面量；验收 grep：`grep -rnE '#[0-9a-fA-F]{3,8}\b|rgba?\(' src --include='*.tsx' --include='*.css' | grep -v 'src/styles/tokens.css'` 应为空。
- 主题三态存 `localStorage["portunnel.theme"]`（`system|light|dark`，默认 `system`）：`system` 不设 `<html data-theme>`，由 `prefers-color-scheme` 跟随系统；显式 light/dark 设属性。`index.html` 的挂载前脚本负责首帧防闪烁，改键名/值必须与 `src/lib/prefs.ts` 同步。
- 视图偏好存 `localStorage["portunnel.view"]`（`cards|list`，默认 `cards`）；工具栏与设置页两个入口共用 App 的 `view` 状态。
- 搜索/状态/标签筛选与 AND/ANY 模式只存在 App 内存中，**不写 localStorage**；重启回到空。
- 快捷键（当前范围）：`⌘N`/`Ctrl+N` 新增隧道、`⌘F`/`Ctrl+F` 或 `/` 聚焦搜索（在设置页会先回列表）、`⌘,`/`Ctrl+,` 开关设置页、`⌘M`/`Ctrl+M` 最小化到托盘、`⌘W`/`Ctrl+W` 进入轻量模式（macOS 由原生菜单触发）、`⌘Q`/`Ctrl+Q` 只弹提示、`⇧⌘Q`/`Ctrl+Shift+Q` 退出，`Esc` 按「浮层 → 编辑器 → 密码弹窗（取消=断开）→ 设置页返回」顺序关闭。映射实现集中在 `src/shortcuts.ts`，App 只注册一个 window keydown 监听。

## 窗口生命周期与轻量模式（`lightweight.rs`）

- **不变式：窗口可见 ⇒ 不处于轻量模式。** 所有显示窗口的路径（托盘左键、菜单「显示主窗口」/「发现新版本」、失败项、Dock 图标 Reopen、密码请求、重复启动唤起）都必须退出轻量模式并恢复应用栏图标。
- **主窗口默认不可见**（`tauri.conf.json` `visible: false`），由 `setup` 按启动方式决定：登录启动（进程参数含自启标记，仅正式构建）直接进入轻量模式静默待命；主动启动只 `show()` + `set_focus()` 显示主窗口；重复启动由单实例插件在插件初始化阶段把参数交给已运行实例并退出，不创建窗口。这样避免登录启动与重复启动的闪窗。
- 关闭按钮 / ⌘W → `CloseRequested` 拦截（`api.prevent_close()`）后进入轻量模式：隐藏窗口、macOS Dock（Win/Linux 任务栏）图标消失，托盘保留，隧道继续运行。最小化 / ⌘M 只隐藏窗口、保留应用栏图标。
- macOS 上必须使用自定义应用菜单（`build_app_menu`）：默认菜单的预定义 Quit 走 `terminate:`，会绕过所有退出钩子；自定义后 ⌘Q 只弹提示，⇧⌘Q 才退出。Edit / Window / Help 子菜单与固定 id 必须保留（复制粘贴、全屏依赖它们）。
- 托盘「轻量模式」用普通菜单项 + 文字前缀「✓」表示状态（`lightweight::menu_label` / `sync_menu_item`），不用原生 `CheckMenuItem`——后者在 macOS 状态栏菜单里的勾选标记不可靠。轻量模式启用后该项同时置灰（`set_enabled`），仅作状态指示、不可点击，退出统一走「显示主窗口」或托盘左键。处理器以 `lightweight::is_enabled()` 为准，切换后同步文字与禁用态；重建托盘菜单后旧句柄失效，必须覆盖 managed `TrayMenuItems` 里的句柄（重建时 enabled 按当时状态初始化）。
- **托盘菜单**（顺序）：显示主窗口 / N 条隧道失败（有红灯时出现，点击显示窗口并让前端切到隧道页 + 失败筛选、清空搜索与标签）/ 全部连接 / 全部断开（存在未断开隧道时可点，由 `tray_status::refresh` 同步）/ 轻量模式 / 发现新版本 vX.Y.Z（已发现且未推迟且未在下载安装时出现，点击只显示窗口）/ 分隔线 / 退出（有隧道在跑时文案带「将断开 N 条隧道」，N = 已连接 + 重连中 + 连接中，不含红灯；点击立即退出，无确认框）。左键单击切换窗口、右键出菜单（`show_menu_on_left_click(false)`）。
- 菜单由前端整体重建（`rebuild_tray`，含悬停文案）或只更新悬停（`set_tray_tooltip`）；触发时机为挂载、语言切换、健康事件、更新状态变化。同一时刻可发生多个触发，`src/lib/trayMenu.ts` 串行化下发并与上次描述比较去重。
- **开发构建与正式构建的差异**：单实例插件与自启插件只在正式构建注册；开发构建可同时多开，且与已安装正式版并存互不拦截；带自启标记在开发构建也按主动启动处理；设置页的「登录时启动」在开发构建显示为不可用。
- **登录时启动开关在设置页**（「快捷键与窗口」分区，不在托盘菜单）：前端通过 `get_autostart_state` 以系统登记为准查询状态，通过 `set_autostart_enabled` 切换（两个命令都直接委托 `startup` 模块，不需要 capabilities 权限）。登记失败时命令返回 `Msg::AutostartFailed`，设置页弹常驻错误提示、选项保持不变。启动时若已登记则按当前路径重新登记一次自愈；初始化查询失败只记日志并显示不可用，不阻断启动。
- macOS 全屏时进入轻量模式：`set_fullscreen(false)` 是异步派发的，必须延迟约 600ms 再隐藏（代际计数作废待执行的隐藏），否则会残留空桌面；退出时恢复原全屏状态。
- 隐藏期间收到密码请求：前端在 `onPasswordRequired` 调 `leaveLightweightMode`，后端 `ensure_visible` 再兜底唤出（原本可见时不抢焦点），避免密码框困在隐藏窗口里等满 5 分钟。
- 全局菜单事件只能注册一个分发器（`on_menu_event` 同时接收应用菜单与托盘菜单事件），不要新增第二个。

## 托盘状态镜像（`tray_status.rs`）

托盘图标是隧道健康的镜像，共四态，按优先级：有 `Failed` → 红角标；否则有 `Reconnecting` → 橙角标；否则有 `Connected` → 绿角标；其余 → 现有 logo 不带角标。只看当下状态，恢复或断开即复原，不要求用户看过（方案与取舍见 `docs/planning/托盘断线提示/`）。

- **图标切换在后端完成**，不经过前端：`tunnel::emit_state` 是唯一的状态广播出口，它末尾调用 `tray_status::refresh`。所以窗口隐藏（轻量模式）或 webview 尚未挂载时同样生效；新增的状态变更路径只要走了 `emit_state` 就自动覆盖。
- **状态表口径**：聚合读的是 `state_map` 全表。配置消失时必须把该 id 的状态置回 `Disconnected`（`TunnelManager::prune_states`，由 `remove_config` / `set_configs` 调用），否则删除一条红灯隧道后红角标永远不消失。`state_map` 是 `StdRwLock`、不可重入：`refresh` 的读锁只在一个独立块内，调用 `emit_state` 时不得持有该锁。
- **图标在运行时合成**（`image` crate，只开 `png`）：从 512 的 `icons/icon.png` 在源尺度上盖角标，再预乘 alpha 缩到目标尺寸（macOS 36×36，其他 32×32）。四态走同一条管线，切换时 logo 不位移；缩放前预乘是为了避免浅色菜单栏上 logo 边缘出现暗边。角标几何与颜色是模块内常量，由单测锁定；合成失败回退到应用默认图标。
- **前端只管文字**：`refresh` 在档位或计数变化时广播 `tunnel://health-changed`（四个计数：failed / reconnecting / connected / connecting），`src/lib/trayMenu.ts` 用它们生成菜单描述与悬停文案（`buildTrayTooltip`），描述变了调 `rebuild_tray`，只有悬停变了调 `set_tray_tooltip`；`applyLanguage` 走同一个同步入口，语言切换不会丢计数与更新项状态。
- `Connecting` / `PasswordRequired` 只计入 `connecting`（用于「全部断开」置灰条件与退出项数量），不算异常也不算已连接：逐条连接时角标不闪烁，密码提示本身会唤出窗口。
- 「全部断开」对红灯隧道也生效（`disconnect_tunnel` 把不在运行的 `Failed` 置回 `Disconnected`），单条红灯隧道仍没有断开入口。
- 「全部断开」是否可点由 `refresh` 在真实广播出口按「存在未断开隧道（含红灯、连接中）」同步到菜单项；菜单重建时由 `build_tray_menu` 按 live state_map 初始化（`tray_status::any_active`）。
- **挂起请求失效（D6）**：前端 `App.tsx` 的 `state-changed` 监听器在某条隧道状态离开 `Connecting` 时，把它在密码/口令/主机密钥三个队列里的请求移除（`promptQueue.removeTunnelPrompts`，只匹配 tunnel 来源，不碰 jumpTest/replace）。这条规则覆盖托盘「全部断开」、5 分钟超时与网络错误进入重连三种场景；选择弹窗的「取消=断开」语义不变。
- 托盘只做原地更新（`set_icon` / `set_tooltip` / `set_menu`），不要销毁重建。

## 标签（labels）

- `TunnelConfig.labels: Vec<String>`（Rust，`#[serde(default)]`）↔ `types.ts` 的 `labels?: string[]`；旧配置/旧导出缺省为空数组，`EXPORT_VERSION` 仍为 1。
- 规范化唯一实现：Rust `model::normalize_labels`、TS `src/lib/labels.ts::normalizeLabels`，两边必须逐字等价。顺序：trim → 丢空 → 按 code point 截断 24 → 大小写不敏感去重（保留首次写法）→ 最多 8 个 → 保留输入顺序；幂等。
- 后端只在四个入口规范化：`store::parse_tunnels`（加载）、`commands::add_tunnel`、`commands::update_tunnel`、`commands::import_tunnels`。**没有标签 CRUD 命令**，筛选完全在前端。
- 标签颜色由 `labelHue`（djb2，哈希前小写）映射到 `--hue-1..8`，不存储颜色；项目色点复用同一哈希。
- 两视图共用一条数据管线：`tunnels → matchesTunnel → sortWithinGroup → buildGroups`（`src/lib/filtering.ts`），不要在列表/卡片里各写一套筛选排序。

## 页内设置

- 设置是整页（`page === "settings"`），不是弹窗：顶栏与状态栏保留，工具栏隐藏；吸顶头返回 + 176px 左导航 + 内容最大宽 680。
- 六分区：外观（主题三卡）/ 列表（默认视图）/ 语言与区域 / 快捷键与窗口（快捷键表、关闭行为说明、登录时启动开启/关闭单选）/ 更新（版本、检查、安装指引折叠）/ 高级（数据目录复制、恢复默认、公钥说明）。
- 恢复默认只重置 theme=`system`、view=`cards`、language=`auto`，不碰隧道、标签、密码、筛选；两次点击确认（4 秒内）。
- 数据目录由只读命令 `get_data_dir`（`store::data_dir_display`）提供，不要在前端硬编码平台路径。

## 其他约定

- **UI 文案经 i18n（react-i18next）**：全部用户可见文案进 `src/locales/zh.json` / `en.json`（zh 为默认与回退语言），组件用 `useTranslation().t`、事件回调等非渲染路径用 `i18n.t` 实例调用；后端不产出任何用户可见文本，只构造 `Msg` 消息码 + 插值参数（`model.rs` ↔ `types.ts` 双侧同步），由 locales 的 `msg.*` 区翻译，改 `Msg` 变体记得三处同步（model.rs / types.ts / locales msg.*，`npm run check:i18n` 校验）。代码注释用英文（仓库历史注释以英文为主，新增代码保持这个风格）。
- `src/types.ts` 的 `TunnelState`/`TunnelConfig` 等类型需要和 `src-tauri/src/model.rs` 手动保持字段一致，改一边记得改另一边。
- `store.rs` 里钥匙串账号命名有约定：密码用 `user@host:port`，记住的目标主机用户名用保留前缀 `__targetuser__@host:port` 区分，避免和真实用户名冲突。新增钥匙串条目类型时沿用"保留前缀"这个模式。
- `parser.rs` 目前只支持单跳 `-L`，明确不支持 `-J`（ProxyJump）；如果要支持多跳，需要同时评估 `tunnel.rs` 里 `direct-tcpip` 转发路径的改动量。
