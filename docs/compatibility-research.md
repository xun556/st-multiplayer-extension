# SillyTavern 接口与兼容性验收

更新日期为 2026-12-04。测试采用独立 Windows 数据目录、两套 SillyTavern 服务、Chrome、合成角色卡及世界书。Playwright 在浏览器侧为 ST 的模型请求提供预设响应。真实后端账号、密钥和聊天记录没有进入测试。

## 版本与验收矩阵

| 项目 | 环境 | 结果 |
| --- | --- | --- |
| 十人房间 | 10 个模拟 WebSocket 客户端 | 连续 100 轮均只指派一名执行者并提交一次，验证 AI 指定十名成员以及第 11 人被拒绝。10 套真实 ST 同房待实测。 |
| ST 核心 | SillyTavern 1.19.1，`82b64a45c34facbc98ff4b9f33c067d3ccab6a17` | 双实例通过。桌面 Enter、手机视口点击原生发送、客机未连接模型时发送、开局前保留草稿和撤回后恢复草稿均已验证。也覆盖一次合并生成、楼层写入、阻止未授权生成与 `/send`、断线补发、退出恢复原聊天和原生输入区。 |
| 魔法棒面板与本轮行动 | ST 1.19.1，Chrome 桌面及 412px 手机视口 | 双实例通过。验证了从魔法棒开关面板、双方按玩家名查看提交、修改、撤回与跳过、保留行动换行、进入下一轮清空预览，以及从聊天楼层查看已结算的行动。其他 ST 版本和第三方主题待实测。 |
| 剧情包 | ST 1.19.1 双实例 | 客机以不同角色卡和聊天补全预设加入，完成发布、逐项预览、确认导入、四项摘要复核、开始游戏和客机接续生成。也验证了退出回原聊天。剧情包与酒馆助手交互脚本、MVU／MVU-Zod 的组合待实测。 |
| 场景历史正文 | ST 1.19.1 双实例 | 验证了公共剧情与分场景选择、纯文本回退、JSON 的 `content` 字段以及合并多个 `<content>` 正文段。 |
| ST 世界书与生成 | 同上，Chat Completions 由 Playwright 模拟 | 世界书关键词和两人行动出现在原生请求中。房主、指定玩家和轮换模式均经过实际浏览器链路验证。 |
| 酒馆助手 | 4.12.3，`092e01f4c5c99d5c02735e2ca7c42aac25a57fb3` | 双实例可显示静态 HTML 状态栏 iframe，楼层渲染发生在变量写入之后。自定义按钮、实时交互脚本及其他版本待实测。 |
| MVU | v0.198.0，`571f5d6439fc66415effb6fc45547cec88ab4062` | 双实例通过。同一回合只有生成者执行解析，玩家接续生成和断线重连后变量一致。 |
| MVU-Zod | 同版 MVU 与 `tavern_resource` 的 Zod 适配，`9e558c072615989b0cde36fc0040f9f41234b131` | 双实例通过。使用本地 Zod 数字 schema，检查了实际 Zod 结束钩子修改的状态、连续扣减、切换执行端与补发。 |
| 原生美化与布局 | ST 默认主题，Chrome 桌面及 360px、412px 手机视口 | 已检查魔法棒联机面板、房间成员卡片、窄屏滚动及输入区行动列表。原生聊天楼层和助手静态 HTML iframe 已验证。TauriTavern 与第三方主题待实测。 |
| 公网部署 | Node 24.20.0、本机 Caddy 2.11.9、Compose 2.40.3 | Compose 配置静态通过，Caddy 实测 HTTPS 和 WSS。Docker 容器运行、公开 DNS/证书和跨网络测试待实测。 |

## 原生适配约定

- 从 `SillyTavern.getContext()` 获取聊天、事件和生成接口。联机聊天存放在叙事角色的新文件中，以房间 ID 区分。
- 联机面板接入 ST 1.19.1 的原生魔法棒菜单。检测不到魔法棒菜单时，入口回退到扩展设置。本轮行动预览来自服务端回合快照。
- ST 1.19.1 通过 `generate_interceptor(chat, contextSize, abort, type)` 的 `abort(true)` 停止生成。扩展仅许可已领取租约的一次 `generate('quiet')`，在原生生成期间暂存合并行动。生成结束后从同一上下文移除暂存消息，双方只应用服务端提交的正式楼层。
- 扩展隐藏或禁用联机会话中容易改写权威聊天的操作，并对已知 ST 斜杠命令施加联机门禁。已信任的本地插件拥有其宿主授予的权限。发现楼层本地变更后可从房间快照校准。
- 分场景回复在同一模型请求中生成，并保留服务端原文与独立场景索引。结构化回复必须提供每个活跃场景的正文。所有场景默认公开。
- 用房主公布的分项摘要核对本地角色卡、世界书、生成正则和预设。版本不一致的执行端会在模型请求之前报告差异。准备室支持手动安装或从剧情包导入。剧情包调用 ST 1.19.1 的角色 JSON 导入、世界书保存、预设管理器及角色正则接口。其他版本的剧情包导入待实测，可使用 ST 的手动安装流程。

## MVU 与助手接口

- 开局通过本地世界书 `[InitVar]` 条目初始化。执行端获取绑定到楼层的 MVU 状态，等待原版 `Mvu.parseMessage` 完成，再提交经过 SHA-256 校验的变量快照。
- 接收端应用 `Mvu.replaceMvuData(..., { type: 'message', message_id })`，发出原生楼层渲染事件。同步楼层使用权威快照，保留稳定消息和楼层关联。重放时按消息 ID 幂等应用，执行端发现变量摘要差异时会先校准。
- 房主可选择关闭变量同步、MVU 或 MVU-Zod。启用后要求本地已加载相应工具。开局 [InitVar]、角色卡脚本和注册 schema 均在本地安装。
- 远端 HTML 代码块只提供经过 DOMPurify 处理的静态预览。测试用 iframe 包含纯 HTML。任意本地状态栏脚本和手动变量事务待单独适配，当前玩家可把购买或状态更新作为普通回合行动提交。
- `tests/st-e2e.mjs` 可通过 `STMP_TEST_HELPER=1` 验证助手。设置 `STMP_TEST_MVU=1` 与 `STMP_TEST_MVU_SCRIPT` 可在隔离实例使用上述官方 MVU bundle。另传 `STMP_TEST_MVU_ZOD_SCRIPT` 可加载实际 Zod 适配模块。脚本路径指向测试 ST 实例上的本地副本。

## 上游核对位置

- ST 扩展入口、上下文和拦截器签名。[官方扩展文档](https://docs.sillytavern.app/for-contributors/writing-extensions/) · [SillyTavern 固定提交](https://github.com/SillyTavern/SillyTavern/tree/82b64a45c34facbc98ff4b9f33c067d3ccab6a17)
- 楼层 iframe 监听渲染事件、Tavern Helper 变量和版本探测。[酒馆助手固定提交](https://github.com/N0VI028/JS-Slash-Runner/tree/092e01f4c5c99d5c02735e2ca7c42aac25a57fb3)
- MVU 的初始化世界书、解析、事件与楼层变量接口。[MagVarUpdate 固定提交](https://github.com/MagicalAstrogy/MagVarUpdate/tree/571f5d6439fc66415effb6fc45547cec88ab4062)
- Zod schema 注册与变量结束事件。[MVU-Zod 适配固定提交](https://github.com/StageDog/tavern_resource/blob/9e558c072615989b0cde36fc0040f9f41234b131/util/mvu_zod.ts)
- 附带的 `references/yijiekkk` 只用于交互研究，详细许可和复用结论见 [参考分析](REFERENCE_ANALYSIS.md)。
