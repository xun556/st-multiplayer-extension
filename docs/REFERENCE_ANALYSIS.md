# 参考项目分析报告：`lucklyjkop/yijiekkk`（异界转生录前端）

> **调研边界声明**：
> - 参考项目 `references/yijiekkk` 为独立 Vue 3 + Vite TRPG / 互动叙事客户端，并非 SillyTavern 原生扩展。
> - 该仓库**未公开后端源码**（仅通过 `src/stores/multiplayerStore.js`、`src/components/MultiplayerBook.vue`、`src/components/RoomLobby.vue`、`src/components/MultiplayerHub.vue` 中的 Socket.IO 客户端事件与载荷推断前端侧交互契约；所有未公开的服务端内部逻辑本文均不作主观臆测）。
> - 该仓库**未授予开源使用许可**（其 `README.md` 明确声明“未补充许可证前，本仓库代码与资源默认不授予开源使用权”）。本项目已将 `references/` 加入 `.gitignore`，**仅研究其设计思路，不复制其任何代码、提示词模板、世界书预设或静态资源**。

---

## 1. 参考项目整体定位与架构特征

1. **产品形态**：独立多端前端（Web / Electron / Capacitor Android），基于 Vue 3 + Pinia + Socket.IO Client（连接至固定后端域名 `https://api.yijzsl.online`，路径 `/api/socket.io`）。
2. **DM 执行模式**：采用**“房主前端即 DM Worker”**架构——房间服务器负责中继信令、维护在线状态与回合状态，实际 AI 调用由房主客户端在本地使用房主自己的 API 配置完成（`host_register_dm_worker` + `host_dm_worker_heartbeat` + `host_process_action` -> 房主调用 `callAI()` -> 回传 `host_ai_response`）。
3. **前端与服务端的职责切分（仅从前端代码可见部分）**：
   - **重度前端状态归并**：`multiplayerStore.js`（2659 行）与 `MultiplayerBook.vue`（7596 行）承担了大量客户端侧去重、时间戳排序、剧本/运行时懒加载、头像/正则清单拉取、本地历史剧本持久化（IndexedDB `db.saveScenario`）以及 DM 提示词构造/宽松 JSON 解析。
   - **无统一单调 `seq` 与 `revision` 校验**：消息去重依赖客户端拼接复合键（`id` + `timestamp` + `role` + `authorId` + `content` 首尾切片），乱序时按 `timestamp` 重排。

---

## 2. 核心维度深入分析

### 2.1 多人联机与房间生命周期
- **大厅与房间发现**（`MultiplayerHub.vue`、`multiplayerStore.js`）：
  - 支持公开房间列表（`room_list_update`）、按人数/密码/名称筛选、创建房间（支持密码、最大人数、剧本元数据）、加入房间（`join_room`）、离线重连自动回归（`room_rejoin_success`）。
  - **资源按需同步机制**：房间列表和初始 `room_state_update` 仅下发轻量 `scenarioMeta` 与 `storyPreviewMessages`（最多 5 条），进入大厅或正文后再通过 `get_room_scenario`、`get_room_runtime`、以及 `/api/multiplayer-avatars/manifest`、`/api/multiplayer-regex/manifest` 懒加载剧本、立绘与正则脚本。
- **房主断线宽限与玩家断线门禁**：
  - `host_disconnect_warning` / `host_reconnected` / `host_disconnect_timeout`：房主掉线后前端展示倒计时横幅，宽限期内恢复则继续，超时由服务端关闭房间。
  - `player_disconnect_pending` / `reconnect_character_selection_required`：玩家重连后若需要重新确认角色，前端会激活门禁（`reconnectCharacterSelectionGate`），禁用行动输入框并提示先在 `RoomLobby` 确认角色。
- **DM Worker 注册与心跳**：
  - 房主进入 `MultiplayerBook.vue` 后发送 `host_register_dm_worker`，并周期性发送 `host_dm_worker_heartbeat`，离开时发送 `host_unregister_dm_worker`，避免多标签页或旧连接同时作为 DM 重复响应。

### 2.2 消息同步与游玩模式（常规 vs 沉浸）
- **实时消息事件**：
  - `story_update`：增量单条剧情消息推送，客户端按 `buildStoryMessageIdentityKey` 去重并在时间戳倒挂时重排。
  - `story_messages_replaced`：房主编辑/截断/重生成后通过 `update_story_messages` 全量替换历史消息列表。
  - `room_runtime_sync` / `request_room_runtime_sync` / `host_prepare_runtime_sync` / `host_submit_room_runtime_sync`：新加入或断线重连的非房主玩家向服务端请求由房主发起“运行态补同步”，将最近剧情、玩家变量、角色变量补齐。
  - `ooc_message`：独立于剧情流的场外聊天（OOC），单独维护环形上限队列。
- **两种叙事模式**：
  - **常规模式**：所有玩家行动与 AI 叙事在同一公屏可见。
  - **沉浸模式（`SCENARIO_PLAY_MODE_IMMERSIVE`）**：DM AI 要求输出结构化字段 `contentPublic`（公共剧情）与 `characterViews`（按角色分配的视角/私密叙事），并严格禁止 `content` 自动回退为 `contentPublic`，防止信息泄露。
- **客户端侧防重生成**：
  - 房主端维护 `hostActionInFlightMap` 与 `hostActionHandledAtMap`（短窗口去重），防止同一个 `actionId` 被重复调用 AI。

### 2.3 角色管理与立绘/外观体系
- **双模式选角**（`RoomLobby.vue`）：
  - **剧本预设角色模式**：房主上传剧本包含 `pregenCharacters`，玩家在 `RoomLobby` 抢占/选择唯一预设角色（`select_character`），断线重连可推荐选回原角色。
  - **自由跑团模式**：无预设剧本时，玩家直接使用自己的本地档案角色。
- **立绘与正则资源分发**：
  - 大体积图片（立绘最大 5MB）不走 WebSocket 广播，而是走 HTTP `FormData` 上传至 `/api/multiplayer-avatars/upload`，房间内仅同步轻量 `avatarManifest` 版本号，客户端按需预取并缓存至本地 IndexedDB；正则脚本同理通过 `regexManifest` 同步，并支持客户端本地开关覆盖（`roomRegexLocalEnabledStateMap`）。
- **OOC 与人物卡查看**：玩家可随时点击队友查看其角色背景、立绘与当前变量状态。

### 2.4 回合机制与控制权
- **三态回合模型**（`MultiplayerBook.vue`）：
  - `idle`（空闲）→ `collecting`（收集中，`expectedUsers` 与 `submittedUsers` 列表 + 服务端下发 `expiresAt` 倒计时）→ `processing`（DM 思考中，`dm_generating`）。
- **AI 驱动的动态下一回合指定（`nextTurnUserId`）**：
  - 每次 DM AI 回复中可携带 `nextTurn` 字段（或旧版 `[NEXT_TURN: ...]` 标记），支持指定 `'ALL'`（全员自由行动）或特定玩家 ID/列表（点名某几名玩家行动）。
  - 前端对 AI 返回的 `nextTurn` 做了极强的容错归一化（支持逗号分隔、JSON 数组、对象嵌套、中英文键名等）。
- **行动提交细节**：
  - 提交 `game_action` 时，若剧本启用了骰子规则（D20/D100/D6），前端会在行动文本前自动附加 `<!-- [系统隐藏信息] 投掷结果 -->` 的 HTML 注释，页面 Markdown 渲染不可见但 AI 可读取。
  - 非当前回合玩家输入会标注为“互动外的 XX 当前输入”。
- **房主特权**：
  - **强制切回合**（`force_next_turn`）：防止某玩家挂机卡死进度。
  - **DM 插嘴**（`host_intervene`）：房主直接以系统/DM 身份发送旁白，不经过 AI。
  - **回滚重生成**（`resendLastAction`）：截断最后一次玩家行动之后的 AI 消息并通过 `update_story_messages` 强制覆盖全房历史。

### 2.5 变量系统（`varPatch` + 状态更新符文）
- **数据结构**：分为 `playerVariables`（按 `userId` 索引）与 `characterVariables`（按 `charId` 索引），支持别名归一化（`userId` / 用户名 / 角色名多键匹配）。
- **更新路径**：
  1. **AI 驱动补丁**：DM 回复中解析出 `varPatch` 数组（`{ userId, varName, newValue }`），由 `host_ai_response` 上报服务端，服务端再广播 `variable_update` / `variables_batch_update`。
  2. **房主手动编辑**：房主可在变量查看器中直接修改或新增任意玩家的变量，通过 `host_update_variables` 同步全房。
  3. **可视化状态更新块**：非沉浸模式下，前端将 `varPatch` 渲染为带分类图标与折叠 `<details>` 的“状态更新符文面板”（`buildStatusUpdateRuneBlock`）追加在剧情正文末尾。
- **本地长程记忆与总结**：
  - 房主本地维护“DM 剧情长期总结”（`localStorage` 按 `roomId` 存储），当消息变长时由房主本地调用 AI 生成增量总结并注入后续 DM 上下文，配合自适应上下文预算（`getAdaptiveDmPromptBudget`）在主请求失败时自动降级短上下文重试。

### 2.6 UI 交互设计
- **三段式联机界面流**：
  1. `MultiplayerHub`：大厅（寻房 / 建房 / 我的剧本三标签页，玻璃拟态卡片 + 搜索/人数/密码过滤）。
  2. `RoomLobby`：准备室（左侧剧本角色选择、中间房间信息与规则、右侧在线玩家与 OOC 聊天；移动端支持抽屉切换）。
  3. `MultiplayerBook`：跑团主界面（左侧队伍成员/状态/技能快捷输入、中间剧情流 + 回合倒计时条 + 行动输入区、右侧 OOC 聊天与工具栏；支持手机端左右抽屉）。
- **技能快捷触发**：点击或长按角色技能按钮可将技能名称自动拼接到行动输入框。
- **AI 输出容错与调试面板**：内置 DM 调试弹窗，房主可实时查看/编辑 DM 提示词、最近一次发送的完整 Prompt、AI 原始回复以及本地剧情总结。

---

## 3. 与当前项目实现及原有 PRD 的对比

| 对比维度 | 参考项目 (`yijiekkk`) | 本项目当前已实现 (`@st-mp/*`) | 原有 PRD 要求与差距分析 |
|---|---|---|---|
| **定位与宿主** | 独立 TRPG 前端，自建渲染/AI 调用/世界书引擎 | 原生 SillyTavern UI 扩展 + 独立 Node/SQLite Room Server | 必须贴合 ST 原生环境（角色卡、世界书、预设、正则、TavernHelper、MVU），不能另起炉灶 |
| **状态权威与同步模型** | 服务端中继 + 房主端负责不少持久化/补同步，客户端按时间戳+内容切片去重 | **严格服务端权威**：单调 `seq` + `revision` + SQLite 事务落盘 + `generationId` / `leaseToken` / `fencingToken` | 本项目在并发防重、防脑裂、断线增量补发（`sync.events` vs `room.snapshot`）上更严谨；但尚未实现房主断线宽限倒计时与自动关闭策略 |
| **API 执行者模式** | 仅支持“房主前端即 DM Worker” | 协议与 `RoomManager` 已支持 `host` / `assigned` / `round_robin` 三种模式及租约回收 | 参考项目无轮换/指定玩家 API 模式；本项目扩展 UI 面板尚未暴露 API 模式切换与“贡献 API”开关 |
| **回合与超时机制** | 支持 `expectedUsers`/`submittedUsers`、服务端 `expiresAt` 倒计时、房主强制切回合、AI 指定 `nextTurn` | 已实现全员收集锁定与 `pass`/`unready`/房主 `pause`/`resume`/`retry`/`reopen` | **可借鉴点**：目前本项目缺少“回合收集倒计时（`expiresAt`）”和“房主强制跳过离线/挂机玩家（`force_next_turn`）”能力 |
| **多场景 / 分头行动** | 无显式多场景拆分，沉浸模式通过 `contentPublic` + `characterViews` 分视角呈现 | 协议与 `RoomManager` 已支持 `scene.create` / `move` / `merge` 及分场景 Prompt 拼装 | **可借鉴点**：可参考其“公共剧情 + 按视角/场景分段”的结构化输出与宽松解析容错思想 |
| **变量与 MVU 兼容** | 自研扁平 KV `varPatch` + 状态更新符文面板 + 房主手动编辑 | `STAdapter` 已预留 `TavernHelper.getVariables` / `replaceVariables` 幂等快照同步 | 本项目需面向真实 **MVU / MVU-Zod / 酒馆助手**（深层对象与事件流），不能降级为扁平 KV，但可借鉴其“单端解析 -> 服务端校验 -> 全端同步”闭环及可视化状态变更提示 |
| **媒体/正则/大载荷** | 立绘与正则走独立 HTTP 接口 + 清单版本号懒加载，不走 WS 广播 | 当前仅 WS 传文本与轻量配置，未处理大头像或正则附件 | 若后续同步角色头像或配置附件，应避免撑爆 WS `1 MiB` 上限，可借鉴清单/按需拉取 |
| **UI 与交互体验** | 完整的三段式大厅/准备室/跑团书界面，含 OOC 聊天、倒计时、重连门禁、DM 调试面板、手机抽屉 | 当前 `packages/extension` 仅有基础折叠面板（创建/加入/成员列表/提交/跳过/退出/探针） | **差距明显**：本项目扩展 UI 需在保持 ST 原生聊天为主阅读区的前提下，补齐成员角色详情、准备进度（如 `3/6`）、OOC 场外聊天、API 承担者与授权开关、房主管理（踢人/暂停/重试/场景管理/导出）、以及移动端适配 |
| **测试与工程化** | 无自动化测试目录，单文件组件高达 7500+ 行，强耦合业务域名 | Monorepo 分包清晰，TypeScript + Zod + Vitest 集成测试已就绪 | 本项目工程可维护性显著更优，后续应继续保持“协议层/服务端/适配器”解耦与高测试覆盖率 |

---

## 4. 对本项目后续开发的借鉴清单（仅设计思路）

1. **回合防卡死与体验增强**：
   - 增加**房主强制推进/跳过未就绪成员**命令（如 `round.force_lock` 或房主代为 `pass`），避免个别成员挂机导致全房卡死。
   - 在回合收集阶段增加可选的**服务端权威 `expiresAt` 倒计时**，客户端仅做展示。
2. **DM 结构化输出容错与“分头行动”解析**：
   - 在多场景（分头行动）或沉浸视角中，AI 返回结构化标签/JSON 时极易出现全角标点、Markdown 代码块包裹等问题，应在 `extension` 侧建立统一的宽松结构化解析器并保留原文回退策略。
3. **DM 调试与提示词可观测性**：
   - 为房主提供只读的“最近一次合并后的 Prompt 预览 / AI 原始返回 / 错误原因”调试视图，极大降低联机排障成本。
4. **OOC（场外交流）频道**：
   - 在联机面板内提供轻量级 OOC 聊天区，将玩家讨论（“这轮谁先上？”、“等我换个预设”）与正式跑团剧情彻底隔离，不污染 ST 聊天记录与 LLM 上下文。
5. **房主断线宽限提示**：
   - 房主掉线自动 `PAUSED` 时，在 UI 上明确展示房主离线状态与等待提示，重连后自动恢复。
6. **大载荷与重连门禁**：
   - 保持“轻量元信息 + 按需/增量同步”原则，避免 `room.snapshot` 携带过量历史或大体积 Base64 图片；并在重连恢复期对未同步完成的操作按钮加锁提示。

---

## 5. 结论与下一步建议

参考项目 `yijiekkk` 在**TRPG 跑团交互体验（OOC、回合倒计时、房主干预、DM 调试、重连门禁、移动端适配）**方面非常成熟，但其架构是针对自研独立前端设计的，缺少服务端单调序/租约防重机制，也无法直接套用到 SillyTavern 原生生态（角色卡、世界书、MVU、酒馆助手）。

建议在本报告确认后，继续沿用本项目既有的**“服务端权威状态 + 原生 ST 适配器”**架构，按计划推进以下工作：
1. **P1/P2 收尾**：补全房主工具栏（强制锁回合、踢人、转移房主、API 模式切换与授权开关、导出存档）、OOC 频道与桌面/移动端响应式 UI。
2. **P3/P4 推进**：完成多场景（分头行动）UI 与结构化解析器、部署脚本（Docker Compose / WSS 反代）与真实 ST/MVU 环境联调清单。
