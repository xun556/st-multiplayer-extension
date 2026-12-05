# ST Multiplayer 通信协议

WebSocket 使用 JSON 文本信封。协议版本为 `1.0.0`。客户端帧上限为 1 MiB，选用长历史分页与独立 HTTP 文件端点处理大数据。

```json
{
  "protocolVersion": "1.0.0",
  "type": "round.submit",
  "roomId": "room_0123456789ab",
  "requestId": "req_123",
  "payload": { "roundId": 1, "revision": 2, "content": "查看站牌" }
}
```

每条房间指令通过当前 WebSocket 会话确定成员身份。持久化房间事件含顺序号 `seq`、回合 `revision` 及唯一 `eventId`。聊天记录也有独立的单调序号，用于 HTTP 历史分页。

## 客户端指令

| 指令 | 权限与行为 |
| --- | --- |
| `room.create` / `room.join` | 空连接创建房间，或用邀请码和可选密码加入 |
| `room.resume` | 空连接使用 `sessionToken` 和 `lastAckSeq` 恢复 |
| `room.start` / `room.close` | 房主在至少两人在线时开始，或解散并撤销房间会话。准备室有剧情包时，在线非房主成员须已确认校验当前包 |
| `room.leave` | 成员离开后按剩余成员重新判断能否推进回合，房主离开会关闭房间 |
| `room.pause` / `room.resume_game` | 房主暂停或恢复回合 |
| `room.park` / `room.wake` | 房主在生成结束后暂停留房，免除房主临时断线关闭并延长有效成员会话至至少 30 天。至少两名成员在线时可恢复 |
| `room.lock` / `room.kick` / `room.transfer_host` / `room.rotate_invite` | 房主管理准入、成员和权限 |
| `room.export` / `room.import` | 通过 WS 小型存档导出或导入。HTTP 端点支持较大存档 |
| `member.update` | 成员修改显示名、Persona、头像引用和本地 API 授权。客户端校验剧情包后可报告当前 `storyBundleHash`，用 `null` 清除已报告的校验 |
| `round.submit` / `round.pass` / `round.unready` | 本轮成员提交、跳过或撤回。校验 `roundId` 与 `revision` |
| `round.force_pass` / `round.force_lock` | 房主跳过指定待准备成员或跳过所有待准备成员 |
| `round.retry` / `round.reopen` | 房主以新租约重试，或退回收集态 |
| `ooc.send` | 发送独立的场外聊天 |
| `scene.create` / `scene.rename` / `scene.move` / `scene.merge` | 房主创建、重命名、移动成员或合并场景 |
| `scene.request_move` | 玩家请求移动，由房主应用 |
| `config.update` | 房主更新生成模式、回合模式、剧情配置摘要、回合限时与断线宽限 |
| `generation.claim` / `generation.heartbeat` | 执行者使用当前回合和租约确认或续期 |
| `generation.result` | 当前执行者提交原始回复与可选变量快照，服务端校验版本、租约与快照摘要 |
| `generation.fail` / `generation.cancel` | 执行者凭租约上报失败，或房主停止生成 |
| `sync.request` | 成员以 `afterSeq` 请求增量，传 `0` 请求完整快照及分页游标 |

## 服务端回执和事件

| 事件 | 包含字段与行为 |
| --- | --- |
| `room.joined` | 成员 ID、会话令牌与房间快照 |
| `room.snapshot` / `sync.events` | 完整状态或连续事件。长聊天快照带 `historyThroughSeq`，客户端先回放分页再解锁行动 |
| `member.changed` / `room.locked` | 成员身份或在线状态、房间锁 |
| `room.parked` | 持久化的留房状态 `parked` 和当前 `round`，快照也携带 `parked` |
| `round.changed` / `round.accepted` | 权威回合状态，或草稿已持久化的直接确认 |
| `scene.changed` / `config.changed` | 活跃场景、移动申请、历史合并映射或版本化配置摘要 |
| `host.disconnect_warning` | 房主离线截止时间或恢复事件 |
| `ooc.message` | 场外消息，独立于剧情与模型输入 |
| `generation.assigned` | 仅向执行者发送，包含冻结行动、合并提示、租约和 fencing token |
| `generation.claimed` / `generation.accepted` | 按请求 ID 对应领取或提交成功 |
| `turn.committed` | 权威用户消息、AI 原文、变量快照及下一轮。分场景回复在 AI 消息元数据中保存公共正文、各场景段落、当轮成员与场景对应关系及场景名称 |
| `room.invite_rotated` / `room.archive` | 发给房主的直接回执 |
| `error` | 错误码与中文说明，例如 `UNAUTHORIZED`、`STALE_REVISION`、`LEASE_EXPIRED` |

临时生成指派和普通直接回执使用 `seq=0`。旧数据库中的私有指派在回放时转为占用原序号的空 `generation.status`。房间事件序号与聊天记录序号用途不同。

## 独立 HTTP 端点

- `GET /health` 返回协议版本和服务状态。
- `POST /api/assets/:roomId` 上传最大 2 MiB 的 PNG、JPEG 或 WebP。使用房间 Bearer 令牌，校验图片类型并返回资产 ID。
- `GET /api/assets/:roomId/:assetId` 使用房间 Bearer 令牌读取共享头像。
- `GET /api/history/:roomId?after=0&through=200` 使用房间 Bearer 令牌读取最多 32 条聊天记录，再用最后一条的聊天序号请求下一页。
- `POST /api/story/:roomId` 由准备室房主使用 Bearer 令牌发布最多 4 MiB 的剧情包 JSON。配置摘要、剧情包 SHA-256 和存储文件同事务写入。房间通过 `config.changed` 广播 `config.storyBundleHash`。
- `GET /api/story/:roomId` 由房间成员使用 Bearer 令牌读取当前剧情包。变更摘要或变量模式会使已发布包失效。剧情包文件随 SQLite 备份保存。
- `GET /api/archives/:roomId` 以房主 Bearer 令牌导出版本化 JSON。
- `POST /api/archives/import` 接受创建房间的字段和 `archive`，总请求上限 64 MiB。校验后返回新房主令牌，再通过空 WebSocket 恢复会话。
