# ST Multiplayer 架构设计 (`docs/ARCHITECTURE.md`)

## 1. 总体架构

系统采用 **服务端权威状态 + 原生 SillyTavern 客户端适配器** 架构：

```mermaid
flowchart TD
    Host["房主 ST + 联机扩展 (.stmp)"] <-->|WS / WSS| Server["权威房间服务 (@st-mp/room-server)"]
    P2["玩家 ST + 联机扩展 (.stmp)"] <-->|WS / WSS| Server
    P3["玩家 ST + 联机扩展 (.stmp)"] <-->|WS / WSS| Server
    Server --> DB[("SQLite / 持久化事件日志与快照")]
    Host -.被授权生成租约时调用.-> HostAPI["房主本地 ST 模型 API"]
    P2 -.被授权生成租约时调用.-> P2API["玩家本地 ST 模型 API"]
```

### 核心原则
1. **服务端权威**：所有房间成员资格、回合状态机、生成租约（`generationId` + `leaseToken` + `fencingToken`）、消息序列号（`seq`）、场景划分与变量快照均以房间服务为准。
2. **密钥不出本地**：模型 API Key 与连接配置永远保存在各玩家自己的 SillyTavern 后端；房间服务与其它玩家不接收、不存储任何 API Key。
3. **单端生成与事务提交**：被授权的执行端使用 ST 原生 `Generate('quiet')`。服务端校验后将权威楼层和变量快照写入同一 SQLite 事务，再向各端广播。
4. **原生 ST 零侵入**：未加入房间时完全不干预 ST 原生行为；退出房间后立即解除发送拦截与事件监听。

## 2. 工程目录结构

```text
st-multiplayer/
├── packages/
│   ├── protocol/        # 共享消息信封、Zod schema、状态机枚举、错误码
│   ├── room-server/     # Node.js 权威房间服务 (ws + SQLite + 状态机 + 限流/鉴权)
│   └── extension/       # SillyTavern 前端扩展 (manifest.json + 适配器 + 联机面板 + 探针)
├── docs/                # 架构、协议、兼容性调研、部署与安全说明
├── tests/               # 跨包集成测试与多客户端仿真测试
├── deploy/              # Docker Compose、Caddy/Nginx WSS 反代示例、一键启动脚本
└── examples/            # 示例多人角色卡、世界书与 MVU 测试配置
```

## 3. 回合与场景状态机

### 3.1 回合状态机
`LOBBY -> COLLECTING -> LOCKED -> GENERATING -> COMMITTING -> COLLECTING`
- 异常/控制状态：`PAUSED`（房主暂停或房主掉线自动暂停）、`FAILED`（生成失败保留冻结行动，等待重试或退回收集）、`CLOSED`（房间关闭）。
- 每次状态转换递增 `revision`，任何携带过期 `revision` 或失效 `leaseToken` 的提交均被拒绝。

### 3.2 分头行动（多场景）与动态回合
- 房间维护全局时间线 `roundId` 与场景表 `scenes: Map<sceneId, Scene>`。
- 每位活跃成员同一时刻属于一个主要 `sceneId`。
- 回合锁定时，服务端按场景分组收集所有活跃成员行动。
- 分头行动采用一次全局结构化生成。服务端从原始模型文本解析公共事件与 `sceneOutputs`，要求每个活跃场景都有正文，并保留全局轮次以及合并前的场景索引。
- 提交分场景回复时记录生成前的成员场景。客户端根据当轮场景展示正文，并保留原始 ST 楼层供展开。生成上下文与变量同步继续使用同一条权威回复。
- 若后续扩展真正私密场景，必须通过服务端按成员 `memberId` / `sceneId` 权限过滤下发消息与快照，**绝不仅靠前端隐藏**。
- **动态下一回合指定（可选）**：默认全员行动。启用 `ai_directed` 后，服务端通过房间成员表校验 `nextTurnMemberIds`。离线成员保留已冻结的回合资格，由房主显式跳过。

### 3.3 回合防卡死、倒计时与 OOC 隔离
- **房主强制推进与跳过**：房主可对挂机/离线成员执行 `round.force_pass`，或执行 `round.force_lock` 立即跳过剩余未提交成员并锁定进入生成。
- **可配置回合倒计时**：房主可配置 `roundTimeoutSec`（`0` 为关闭）；收集阶段由服务端计算权威 `deadlineAt`，到期自动将未提交成员标为跳过并锁定推进。
- **房主断线宽限**：房主掉线后房间进入 `PAUSED` 并广播 `hostGraceSec` 倒计时；宽限期内房主重连自动恢复，超时由服务端关闭房间（`CLOSED`）。
- **暂停留房与续局**：房主可在生成结束后设置持久化的 `parked` 状态，保留已提交行动，忽略房主断线宽限。房主与其他成员使用原会话返回，至少两人在线时由房主恢复。浏览器记住该 ST 账号最近的房间，会话令牌留在该浏览器的本地存储。
- **独立 OOC 通道**：`ooc.send` / `ooc.message` 仅用于玩家场外沟通，独立持久化，不写入 ST 剧情楼层，也不进入 LLM Prompt 上下文。
- **DM 调试可观测性**：扩展侧为房主与当前执行者提供只读 DM 调试面板，展示最近一次合并后的 Prompt、AI 原始输出、当前生成租约状态与最近错误原因。
- **大体积资源按需加载**：头像等大体积资源通过独立 HTTP `/api/assets/:roomId` 接口按需拉取与缓存，不走 WebSocket 广播。

## 4. 幂等与故障恢复
- **断线重连与同步门禁**：客户端从最后确认事件请求补发。出现缺口或较大历史时，先取一致性快照并按需分页，再恢复操作。生成指派独立于持久事件序列。
- **生成租约与 Fencing**：执行者领取任务后获得 `leaseToken` 与租约过期时间，需定期发送 `generation.heartbeat`；超时或房主取消/重试后旧租约立即作废，迟到结果被拒绝，防止双重提交。
- **计费提醒**：网络中断时外部模型 API 可能已产生调用，服务端只保证权威剧情至多提交一次；重试前 UI 明确提示可能重复计费。
