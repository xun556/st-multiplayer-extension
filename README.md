# ST Multiplayer 多人联机

## 0.1.3

- 房主可以复制完整邀请，准备室会提示在线人数、API 授权和剧情校验缺哪一项。
- 「暂停留房」可以保留成员、剧情和已提交行动，玩家用同一浏览器返回后可继续原回合。修复最后一个待提交成员离开后回合卡住的问题。
- 场外消息以带人名的弹幕显示。分头行动时，聊天楼层显示公共剧情和玩家当轮所在场景。
- 指定 API 执行者与成员管理使用不同的选项。运行探针和生成诊断集中在「排障」。

房主请先更新 [房间服务](https://github.com/xun556/st-multiplayer-extension/tree/room-server) 并重启，再让玩家通过 SillyTavern 的扩展管理更新。手动安装可下载 [0.1.3 ZIP](https://github.com/xun556/st-multiplayer-extension/archive/refs/tags/v0.1.3.zip)。

## 0.1.2

- 房间面板显示等待玩家提交、等待生成或本机同步的时长。
- 「生成诊断」显示剧情校验、SillyTavern 原生生成（含 API）、MVU（启用时）、提交结果和本机同步的耗时。
- 多本世界书并行读取。0.1.1 房间服务可继续使用。

通过 Git 安装的玩家可在 SillyTavern 的扩展管理中更新。手动安装的玩家可下载 [0.1.2 ZIP](https://github.com/xun556/st-multiplayer-extension/archive/refs/tags/v0.1.2.zip)，解压后复制其中的扩展文件。

## 0.1.1

- 房间上限提高到 10 人（含房主）。AI 可指定 10 名成员参与下一轮，房间可保存和恢复最多 10 个场景。
- 场景历史提取剧情正文，支持 `<content>` 标签及 JSON 的 `content` 字段。

通过 Git 安装的玩家可在 SillyTavern 的扩展管理中更新。若通过解压安装，可用本分支的文件更新扩展目录。

十人上限由房间服务执行。房主可从 [房间服务源码与更新说明](https://github.com/xun556/st-multiplayer-extension/tree/room-server) 获取 0.1.1 服务端，重新构建并重启房间服务。
