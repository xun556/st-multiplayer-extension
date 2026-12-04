# 开发计划与交付阶段清单

2026-12-04 接管验收结果记录在 [开发进度](../DEVELOPMENT_PROGRESS.md)。下文保留原阶段门槛，便于对照公网验收、配置分发及目标美化和交互脚本覆盖。

> 根据 `SillyTavern-Multiplayer-PRD.md` 与 `docs/REFERENCE_ANALYSIS.md` 审核结论更新：在严格保持「服务端权威状态 + 原生 SillyTavern 适配器」架构前提下，将批准的 10 项体验与机制增强合理分配至 P1–P5 各阶段。

- [x] **P0 调研与设计基线**
  - 核查 SillyTavern `events.js`、扩展接口、TavernHelper/MVU 公开文档及现有联机项目许可证
  - 输出 `docs/compatibility-research.md`、`docs/ARCHITECTURE.md`、`docs/PROTOCOL.md`、`docs/REFERENCE_ANALYSIS.md`、`AGENTS.md`
  - 编写 P0 浏览器控制台最小探针 (`packages/extension/src/probe.js`)
- [ ] **P1 基础联机 (MVP)**
  - 初始化 Monorepo (`pnpm-workspace.yaml`, `packages/protocol`, `packages/room-server`, `packages/extension`)
  - 实现 `protocol` Zod Schema 与错误码
  - 实现 `room-server`（SQLite 持久化、回合状态机、2–6 人、防重复提交租约、重连补发）
  - **回合防卡死与可观测性增强**：
    - 房主强制推进回合 (`round.force_lock`) 与跳过挂机/离线玩家 (`round.force_pass`)
    - 可配置、可关闭的回合收集倒计时 (`roundTimeoutSec` + 服务端权威 `deadlineAt`)
    - 房主断线宽限倒计时 (`hostGraceSec` + 宽限期内自动暂停等待、超时关闭)
    - 独立 OOC 场外聊天频道 (`ooc.send` / `ooc.message`，不进入正式剧情上下文)
    - 玩家角色详情（描述/头像）、在线状态与行动提交进度展示
  - **重连与门禁**：重连恢复期同步门禁（未完成快照/增量校准前锁定行动提交，防止状态分叉）
  - **原生 ST 适配器与双端 UI**：`manifest.json`、ST 适配器、原生发送拦截、不重造独立酒馆（保留 ST 原生聊天区）、桌面与移动端响应式折叠/抽屉布局
  - 完成模拟 6 客户端、多轮、强制推进、OOC、房主断线宽限与断线重连集成测试
- [ ] **P2 部署、API 切换与可观测调试**
  - 支持 `host` / `assigned` / `round_robin` 三种 API 执行模式与本地 API 贡献授权开关
  - 配置版本化快照同步与本地密钥零泄露保障
  - **DM 调试面板**：仅对房主/当前执行者可见的只读诊断视图，展示实际合并 Prompt、AI 原始回复、生成状态与错误原因
  - **大体积资源按需加载**：提供独立 HTTP 资产接口（`GET/POST /api/assets/:roomId/:assetId`）与轻量清单版本号，头像等大资源不阻塞 WebSocket 剧情同步
  - 提供一键启动脚本、Docker Compose、Caddy/Nginx WSS 反代配置示例
- [ ] **P3 原生兼容与 MVU/助手**
  - 实现来源标记 (`extra.stmp.fromRemoteCommit`) 与事务锁 (`isApplyingRemoteCommit`)，避免远端消息触发二次生成或 MVU 重复计算
  - 实现 MVU 单端解析 + 权威变量快照广播与幂等应用（`TavernHelper.getVariables` / `replaceVariables`）
  - 一致性事务同步：确保变量更新、重新生成、消息编辑/删除/回滚（若开放）在所有客户端保持同 `revision` 一致
  - 输出真实 ST/TavernHelper/MVU 实测矩阵与示例卡（未实测项严格标为「待实测」）
- [ ] **P4 分头行动（多场景与动态回合）**
  - 实现 `scene.create` / `scene.move` / `scene.merge` 与分场景行动收集
  - **公共剧情与分场景叙事机制**：单次全局结构化 AI 调用（公共事件 + 按 `sceneId` 分段叙事）+ 宽松结构化解析器（容错全角标点与代码块）+ 原文回退；若未来扩展真正私密场景，必须通过服务端按 `memberId` 权限过滤下发
  - **可选动态下一回合指定机制**：默认全员行动后统一生成（`turnMode: 'all'`）；房主可选开启 `turnMode: 'ai_directed'`（支持 AI 指定下一回合预期行动玩家列表 `nextTurnMemberIds` 并由服务端校验合法性与可随时切回全员）
- [ ] **P5 安全、性能与发布**
  - 邀请码限速、Origin 校验、日志脱敏、100 轮无漂移压测
  - 完善中文 `README.md`、安装/升级/卸载、存档导入导出与备份恢复指南

