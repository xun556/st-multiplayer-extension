# ST Multiplayer 多人联机

2–10 名玩家（含房主）各自在 SillyTavern 中安装扩展，使用同一个房间服务，共享回合、剧情及分头场景。所有有资格的成员提交或跳过后，房间指派一名已授权玩家使用自己的 SillyTavern API 生成。房间服务负责 WebSocket、事件与 SQLite 存档。

当前是联机预览版。已验证 SillyTavern 1.19.1、酒馆助手 4.12.3 的下文所列场景。兼容范围和待完成事项见 [兼容性矩阵](docs/compatibility-research.md) 与 [开发进度](DEVELOPMENT_PROGRESS.md)。

## 安装

1. 安装 Node.js 24 和 pnpm 12。在项目根目录运行 `pnpm install --frozen-lockfile` 与 `pnpm build`。
2. 每名玩家可以在 SillyTavern 的扩展管理中通过 Git 地址 `https://github.com/xun556/st-multiplayer-extension` 安装，之后通过扩展管理更新。手动安装时，将 `packages/extension/dist` 的文件或已有的 `dist/st-multiplayer-0.1.1.zip` 解压内容放到各自 SillyTavern 用户数据下的 `default-user/extensions/st-multiplayer/`。使用多个 ST 用户时，把 `default-user` 换成目标用户目录。确认扩展目录直属 `manifest.json` 和 `style.css`，以及 `src/index.js`。
3. 刷新 ST，点击输入框左侧的魔法棒，在菜单中打开「多人联机」。所有准备提供 API 的玩家先在自己的 ST 配好 API，并打开相同版本的叙事角色卡、世界书、生成预设和生成正则。切换 API 后如有配置变化，重新勾选授权。安装目标插件或卡内脚本时只使用自己确认过的来源。

## 局域网

房主在 Windows 项目目录运行以下命令。`-AllowedOrigin` 填各玩家浏览器地址栏里的 **ST 页面源**。未传该参数时，房间服务允许浏览器从任意源尝试连接，入房仍需要邀请码和设定的房间密码。

```powershell
./deploy/start-lan.ps1 -Port 8787 -AllowedOrigin 'http://127.0.0.1:8000','http://localhost:8000'
```

房主可通过 `ws://127.0.0.1:8787` 建房，其他设备填写房主的局域网地址，例如 `ws://192.168.1.25:8787`。在 Windows 防火墙中只对专用网络放行房间服务端口。HTTPS ST 页面使用 WSS。每人在自己设备通过 `localhost` 或 `127.0.0.1` 打开 ST，可以在访问局域网房间时保留 Web Crypto 功能。Windows 启动脚本默认优先使用 `D:\AppData\st-multiplayer` 持久化数据库。

## 公网 HTTPS / WSS

1. 准备域名和可访问的 Docker 主机。把 `deploy/.env.example` 复制为 `deploy/.env`，填写 `STMP_DOMAIN` 与允许的 ST 页面源 `STMP_ALLOWED_ORIGINS`。
2. 从根目录运行 `docker compose --env-file deploy/.env -f deploy/compose.yaml up -d --build`，确认域名指向该主机并开放 TCP 80、443。
3. 检查 `https://你的域名/health`，客户端使用 `wss://你的域名`。Compose 持久化 SQLite 和 Caddy 证书，只映射反向代理端口。如果使用隧道，只将房间服务端口接入隧道，并启用 HTTPS/WSS。

## 开局与回合

- 房主创建房间并分享邀请码。全员选择自己的显示名，按需授权共享 Persona 或上传头像。至少两人在线时，房主选择「开始游戏」。
- 在联机聊天的 ST 原生输入框写行动，点发送即可提交。启用 ST 的 Enter 发送设置后，按 Enter 也可以提交，Shift+Enter 换行。普通玩家未连接本地模型也能点发送。输入框上方可查看回合进度、跳过或撤回，提交的行动锁定前可以重新发送更新。
- 输入框上方会按玩家显示本轮已提交的行动和跳过状态。重新提交会更新预览，撤回会移除该条。草稿只保存在当前页面的输入框中。回合结算后，可以在聊天楼层按玩家名查看行动。
- 房主可以跳过未准备成员、暂停、取消生成、重试或退回收集。
- 「房主控制」可在回合边界切换房主、指定玩家或轮换 API。承担者须自行授权。房主可以创建、重命名和合并场景，玩家可申请移动。需要为房主切换自己的 API 连接时，先在 ST 中重连目标模型，再发布更新的房间配置。
- 「场景历史」可以公开查看公共剧情和各场景的正文。面板识别 `<content>…</content>` 和 JSON 的 `content` 字符串。普通纯文本回复直接显示。
- 每个房间对应名为 `STMP-room_…` 的专用聊天。退出会回到原聊天。房主退出会解散房间，继续游戏前可先转移房主。

## 剧情包

1. 房主在准备室打开「剧情包」，选择「发布当前剧情包」。扩展从当前叙事角色读取角色卡文本、角色绑定世界书、生成正则和聊天补全预设。
2. 玩家打开任意普通角色聊天后加入房间，选择「检查本地配置」。面板逐项显示配置一致、存在差异或资料未找到。配置不同时，选择「确认导入」，SillyTavern 会安装本地副本并切换联机聊天使用的角色与预设。
3. 已发布剧情包的房间会等待在线玩家通过当前版本的校验，再允许房主开始游戏。房主重新发布后，玩家可以再次检查。退出房间后，扩展恢复进入前的聊天与原预设，导入的资料可在 ST 中管理。

首版在准备室安装，支持一份角色绑定世界书、聊天补全预设和生成正则，单个剧情包最大 4 MiB。脚本、立绘、连接设置和聊天记录不在包内。参与生成的各端仍需保持世界书扫描设置一致。已有不兼容的全局正则时，面板会提示先在 ST 调整。

### 角色卡适配

房主选中一张叙事角色卡建房。把原本只与单个玩家互动的提示改为主持多人剧情，让模型根据每轮汇总的「玩家名 / Persona」区分行动者。每位玩家可以在自己的 ST 选择 Persona，并在加入时勾选共享。

可以在角色卡的描述或系统提示加入一句「根据玩家名单分别推进每位玩家的行动。把剧情正文放在 `<content>…</content>` 内，状态栏与变量更新放在标签外。」开启分头行动或 AI 指定下一轮时，按联机提示输出外层 `<stmp_output>`，把正文标签写在公共剧情或对应场景的字符串里。

依赖酒馆助手、MVU 或 MVU-Zod 的卡需要参与者在各自 ST 安装相应脚本。房主在「房主控制」选择对应的变量同步模式，并用一轮生成确认初始化和同步。普通叙事卡可以先用 [海岸车站示例](examples/coastal-station.character.json) 对照。

## 数据、备份和升级

- 房间服务保存成员、Persona、剧情、变量、场景、场外消息、头像及已发布的剧情包。房间运营者能够读取 SQLite 数据，当前生成者可读取本轮所需上下文。房间玩家可读取房间内公开剧情和头像。API 连接与密钥保存在各自 ST 后端。连接受 TLS 保护，房间内容可由服务端读取。
- 关闭之前可从房主面板导出 JSON。可以用「从存档开房」导入不超过 63 MiB 的剧情存档，恢复已提交剧情、当前场景、合并场景映射与变量快照。新房间使用新的成员会话与邀请码。头像文件、剧情包和未提交行动随 SQLite 全量备份保存。`STMP_CLOSED_RETENTION_DAYS` 默认为 `0`，保留已关闭房间。设为正整数会在相应天数后清理已关闭房间的数据。
- 全量备份时先停止房间服务，再复制 SQLite 数据目录。升级时备份并重新构建服务端和扩展，给所有玩家更新扩展文件。恢复时先停止服务再用备份替换数据目录。卸载时先退出房间，再移除各自 ST 的扩展目录。ST 原生聊天备份按 ST 自身流程处理。

## 可复现验证

```text
pnpm typecheck
pnpm test
pnpm build
```

`tests/st-e2e.mjs` 需要两套隔离的 SillyTavern 实例、构建后的插件、Chromium 和 `playwright-core`。设置 `STMP_TEST_ST_URLS`（两个 ST 地址，以逗号分隔）及 `STMP_TEST_ROOM_URL`，可用 `STMP_BROWSER_EXECUTABLE` 指定 Chrome 路径，再运行 `node tests/st-e2e.mjs`。独立安装 Playwright 时，用 `STMP_PLAYWRIGHT_MODULE` 指向其 `index.mjs`。打开 `STMP_TEST_STORY_BUNDLE=1` 可让客机使用不同资料，覆盖剧情包发布、预览、导入、校验和后续生成。打开 `STMP_TEST_HELPER=1` 可校验安装后的助手 iframe。测试会截获 ST 原生模型请求并返回固定响应，请在测试专用实例中运行。
