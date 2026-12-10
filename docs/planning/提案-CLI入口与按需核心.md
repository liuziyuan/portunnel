---
kind: proposal
status: accepted
summary: 按 DEC-ARCH-001 一步到位实施按需核心：核心抽库、启动分流与单核心仲裁、回环 HTTP+token 控制通道、CLI 子命令（open/list/status/up/down/shutdown）、GUI 客户端化改造与 PATH 命令注册。
---

# 提案：CLI 入口与按需核心（一期实施）

> 状态：已确认，待实施
> 关联：[[决策-按需核心架构]]（本提案的全部架构规则以该决策为准）、`src-tauri/src/`（lib.rs / commands.rs / manager.rs / tunnel.rs）、`src/api.ts`
> 读者：后续实施者（人类或 subagent）

## 0. 一句话结论

把现有 Tauri 应用改造成「按需核心 + 双客户端」形态：核心逻辑抽为独立库，同一二进制按启动方式分流 GUI / 无界面核心 / CLI 客户端三种角色，CLI 提供 agent 完整闭环（查-连-用-断-收尾），GUI 降级为客户端视图、用户可见行为不变。

## 1. 问题

- AI agent（skill 驱动）无法操作 GUI，无法自主完成「连隧道 → 用 → 断」闭环，只能求助人类。
- 应用「用完即退」的使用模式下，CLI 若作为独立进程自行起隧道会与 GUI 运行态分裂。
- 需要一条不分裂运行态、不加常驻服务、不拆二进制的 CLI 路径。

## 2. 现状核对

| 事实 | 出处 | 对本提案的意义 |
|---|---|---|
| `store.rs` / `model.rs` 零 Tauri 依赖 | grep 查证 | 可直接平移进核心库 |
| `manager.rs`（6 处）/ `tunnel.rs`（8 处）的 Tauri 引用均为「签名传 `&AppHandle` 用于 emit 状态事件」 | grep 查证 | 事件出口可抽象为 trait/广播，状态机不需重写 |
| `commands.rs` 19 个命令，全部薄封装委托 `manager` / `store` | `commands.rs` | 控制通道端点与现有 command 一一对应，无新逻辑 |
| `connect_tunnel` 已含端口探测、外部隧道接管、坏端口清理防御链 | `commands.rs` | CLI `up` 必须复用此路径（决策 R6） |
| 无 single-instance 插件 | `lib.rs` | 单核心仲裁需自建（锁文件 + 握手） |
| 错误已消息码化（`Msg`），前端经 locales 翻译 | i18n 提案 / CLAUDE.md | 控制通道透传 `Msg` 码天然兼容 GUI；CLI 侧处理见 §5 待定项 |
| 钥匙串 ACL 绑定二进制签名 | macOS 机制 | 同二进制分流 = 零新增授权问题 |
| 数据目录固定（`store.rs`，跨平台已知路径） | `store.rs` | 锁文件与 token 文件的落点 |

## 3. 方案

### 3.1 工作空间与核心抽库

- Cargo workspace 拆两 crate：`portunnel-core`（model / store / manager / tunnel / parser / probe / transfer / socks / 事件广播抽象 / 控制通道服务）+ 现有 `src-tauri` 壳（Tauri 窗口、托盘、command 适配）。
- 事件出口抽象：`manager` / `tunnel` 中所有 `&AppHandle` 参数替换为事件广播口（`tokio::broadcast` 或 trait sink）。Tauri 壳的实现往窗口 emit；控制通道的实现往 SSE 订阅者推。**状态机逻辑零改动**。
- 验证锚点：抽库完成后 GUI 全功能行为不变（先做纯重构再接通道，回归风险分层）。

### 3.2 启动分流与单核心仲裁

- `main` 入口按 argv 分流：无 GUI 期望的子命令（`list`/`status`/`up`/`down`/`shutdown`）→ CLI 客户端路径；`open` 或无参数 → 确保核心在跑后拉起 GUI；核心模式由 Tauri setup 内启动核心服务（GUI 兼职核心）或独立无界面进程（headless 核心）。
- 数据目录锁文件 `core.lock`（原子创建）：记录核心 PID + 控制通道实际端口。
- 客户端流程：读锁文件 → `GET /health` 握手（进程活且响应）→ 活：做客户端；死/无响应：清锁文件，尝试自任核心。
- 双核心竞态：锁文件 `create_new` 原子性裁决，失败方回退为客户端并重试握手。
- `portunnel open` 的 GUI 拉起需平台脱钩（macOS 走系统启动方式使窗口进程脱离当前终端会话；Windows/Linux 用分离进程组 + stdio 重定向 null），避免 `open` 命令挂着终端。

### 3.3 控制通道

- 回环 HTTP 服务（仅 `127.0.0.1`）+ Bearer token。端口策略：默认固定端口，被占则退避随机端口并写入 `core.lock`，客户端从锁文件发现。
- token：首启随机生成，写数据目录 `cli-token`（0600），请求头校验。
- 端点（与现有 command 一一对应，无新业务逻辑）：
  - `GET /health`（含版本号，防 GUI/核心版本错配静默出错）
  - `GET /tunnels`、`GET /tunnels/:id`（← `list_tunnels`）
  - `POST /tunnels/:id/connect|disconnect|reconnect`、`POST /tunnels/reconnect-all`
  - `POST /password`（← `submit_password`，GUI 客户端用）
  - `GET /events`（SSE，状态变化推送，GUI 客户端用；agent 不用）
  - `POST /shutdown`（仅 headless 核心生效）
- 密码 pending 状态经 `GET /tunnels/:id` 可见（GUI 据此弹窗）；无客户端认领时核心不挂起等待。

### 3.4 CLI 子命令

- `clap` 定义：`portunnel`（无参数 = open）、`open`、`list`、`status <名称|id>`、`up <名称|id>`、`down <名称|id>`、`shutdown`、`--version`、`--help`。
- 名称/id 双匹配：按名称匹配到多条时报错并列出让用户消歧。
- `up` 完全复用 `connect_tunnel` 防御链（决策 R6）。
- 密码降级：核心对 CLI 路径的连接请求遇「需密码且未记住」→ 立即返回明确错误（引导先去 GUI 记住密码）；GUI 在场时同一隧道正常弹窗流程不受影响。
- 输出机器友好：`list` / `status` 支持 `--json`。

### 3.5 GUI 客户端化

- `src/api.ts` 全部 `invoke` → 通道 HTTP 客户端；全部 `listen` → SSE 订阅。函数签名与返回类型保持不变，让组件层零改动。
- GUI 启动仲裁：锁文件无效 → GUI setup 内兼任核心；有效 → 作为客户端接入（界面上能看到 headless 核心起的隧道并控制）。
- `Msg` 消息码经通道透传，前端翻译机制不变。
- GUI 关窗退出：有活跃隧道时弹确认「退出将断开 N 条隧道」；确认后断开并释放核心角色。

### 3.6 命令注册（PATH）

- GUI 首次启动自动安装 `portunnel` 软链：优先 `/usr/local/bin`，权限不足退 `~/.local/bin` 并提示 PATH 设置；设置页提供「重新安装命令行工具」入口。

## 4. 边界与不变式（验收标准）

1. **GUI 行为不变**：列表 / 增删改 / 连断重连 / 密码 / 导入导出 / 分组排序 / 托盘 / 最小化隐藏，全部与改造前一致。
2. **agent 闭环**：应用完全未运行时，`up` → `status` → `down` → `shutdown` 全程成功，且期间不弹出任何 GUI。
3. **混合可见**：GUI 开着时 CLI `up` 的隧道立即出现在 GUI；headless 核心在跑时 `open` 的 GUI 能看到并控制全部隧道。
4. **单核心**：并发触发两个「当核心」候选，最终只存活一个核心。
5. **凭据安全**：GUI 记住的密码，headless `up` 直接可用、无钥匙串弹框；CLI 全程无密码明文出现在 argv / 环境变量 / 日志。
6. **`tunnel.rs` 零警告** 保持；新增模块同标准。

## 5. 决策项与取舍

**已定**（讨论中确认）：

- 一步到位，不做「GUI 内嵌服务」中间态（人类拍板：分两步的中间态在「应用经常没跑」前提下无价值）。
- 一期命令集不含 `add` / `remove`：涉钥匙串写入与误建风险，且隧道集合相对稳定，属低频需求；二期评估时复用 parser 即可。
- 通道选回环 HTTP 而非 Unix socket / 命名管道：三平台行为一致、客户端零依赖（curl 即可调试）；接口抽象留好，若 macOS 防火墙对监听端口提示成为实际困扰，可降级替换为 UDS（见 §6）。

**待定项（附推荐，实施时确认）**：

- **CLI 输出文案语言**：推荐英文短语（CLI 世界惯例 + agent 为主要消费者，英文对 agent 更稳），不走 `Msg` 码翻译链——CLI 是无 React 的 Rust 客户端，为它内嵌翻译表是过度设计。GUI 文案继续走 i18n 双语，两者不冲突。需人类点头后写入约定。

## 6. 风险与对策

| 风险 | 对策 |
|---|---|
| 双核心竞态（CLI 拉起与用户双击图标同瞬间） | 锁文件 `create_new` 原子裁决 + 失败方回退握手；僵尸核心（锁在、进程死）由 `/health` 握手检出后清理 |
| 大改动回归面（一步到位的代价，已接受） | 分层落地：先纯抽库重构回归一轮，再接通道与 CLI；§4 清单逐项验收 |
| macOS 防火墙对监听端口的提示 | 回环监听通常不触发；若实际成为困扰，通道降级为 UDS（端点协议不变，仅传输层替换） |
| headless 核心访问钥匙串意外弹框 | 同签名同二进制理论不弹；验收清单含此项，若复现再评估 keychain 解锁时机 |
| 版本错配（升级后旧核心残留、新 CLI 接入） | `/health` 携带版本号，客户端发现不匹配即提示重拉核心 |
| GUI 退出孤儿进程（GUI 兼职核心崩溃） | 核心与 GUI 同进程则随进程终止，隧道断开符合「用完即走」预期；headless 核心独立进程不受影响 |

## 7. 不做什么（非目标）

见决策文档 §5（常驻 daemon、独立二进制、TUI、对外事件推送、CLI 密码输入），另加：

- 一期不做 `add` / `remove` / `edit` 类写配置命令。
- 一期不做 headless 空闲自停（显式 `shutdown` 已够，自停引入误断风险）。
- 一期不改任何隧道业务行为（连接、重连、探测逻辑原样复用）。

## 8. 实现清单

1. **核心抽库**：建 workspace，迁移 `model` / `store` / `manager` / `tunnel` / `parser` / `probe` / `transfer` / `socks` 至 `portunnel-core`；事件出口改广播抽象；Tauri 壳接回。跑 `cargo build` + `cargo test` + GUI 全量回归（对应 §4.1）。
2. **控制通道服务**：core 内实现回环 HTTP + token + SSE + `/health`（含版本）；端点对齐 §3.3；token 文件与锁文件落数据目录（0600）。
3. **仲裁与启动分流**：`core.lock` 原子创建、`create_new` 竞态裁决、`/health` 握手与僵尸清理、argv 分流、`open` 的平台脱钩拉起。
4. **headless 核心模式**：无界面进程启动核心服务（含托盘外常驻、日志落文件）；密码降级路径（CLI 请求遇 pending 密码即报错返回）。
5. **CLI 客户端**：clap 子命令全套；名称/id 匹配与消歧；`--json` 输出；错误文案（语言按 §5 待定项定稿后实现）。
6. **GUI 客户端化**：`src/api.ts` invoke→HTTP、listen→SSE（签名不变）；GUI 启动仲裁接入；关窗确认弹窗（活跃隧道计数）。
7. **命令注册**：首启软链安装（`/usr/local/bin` → `~/.local/bin` 降级链）+ 设置页重装入口。
8. **验收**：按 §4 六条逐项验收，含混合场景与并发竞态用例；`npx tsc --noEmit` / `cargo clippy --lib` 清零新增警告。
