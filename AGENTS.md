# AGENTS.md — ST Multiplayer 项目开发指南

## 项目概述
本项目为 **SillyTavern 多人联机扩展（ST Multiplayer）**，采用「服务端权威状态 + 原生 ST 客户端适配器」架构，支持 2–10 名真人玩家通过局域网或互联网加入同一房间进行共享剧情、分头行动、API 切换及 MVU/酒馆助手兼容。

## 工程结构
- `packages/protocol`: 共享 WebSocket 消息协议、Zod 运行时校验、状态机常量与类型定义。
- `packages/room-server`: 权威房间服务（Node.js + `ws` + SQLite 持久化 + 回合/场景状态机 + 鉴权与限流）。
- `packages/extension`: SillyTavern 前端 UI 扩展（`manifest.json`、`index.js`、原生 ST 适配器、联机面板、CSS 命名空间 `.stmp-*`）。
- `tests/`: 单元测试、多客户端集成测试、P0 接口探针与 E2E 仿真测试。
- `docs/`: 架构、协议、兼容性调研与安全/部署文档。

## 核心约束（来自 PRD）
1. **禁止修改 ST 核心源码**作为默认实现；优先使用 `SillyTavern.getContext()`、`eventSource`、`event_types` 等公开接口，内部接口集中封装在适配器层并标注版本与回退方案。
2. **禁止提交真实 API Key、个人聊天或账号数据**。
3. **服务端权威**：回合状态、成员资格、生成租约（`generationId` + `leaseToken`）、消息顺序（`seq`）和变量快照均以服务端为准。
4. **未加入房间时不改变 ST 原有行为**；退出房间后必须解除拦截并恢复原生按钮与聊天功能。
5. **不伪造兼容**：未在真实 ST/TavernHelper/MVU 环境中实测通过的功能，必须在文档与兼容矩阵中明确标为「待实测」。

## 常用命令
- 安装依赖：`pnpm install`
- 类型检查：`pnpm typecheck`
- 运行测试：`pnpm test`
- 构建产物：`pnpm build`
- 启动本地房间服务：`pnpm --filter @st-mp/room-server dev`

## 工具操作规范
- 禁止并行调用文件写入和编辑工具，改为串行执行。
- 每次工具调用必须提供完整的必填参数。
- 修改已有文件前先读取文件。
- 如果文件写入工具反复失败，使用 PowerShell 或 Node.js 脚本完成文件操作。
- 每次写入后检查文件是否存在、内容是否完整。
- 完成当前阶段的编译和测试后，再进入下一阶段。
- 保留已有开发成果，不要重新初始化整个项目。
