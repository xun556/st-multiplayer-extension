# ST Multiplayer 多人联机

## 0.1.1

- 房间上限提高到 10 人（含房主）。AI 可指定 10 名成员参与下一轮，房间可保存和恢复最多 10 个场景。
- 场景历史提取剧情正文，支持 `<content>` 标签及 JSON 的 `content` 字段。

通过 Git 安装的玩家可在 SillyTavern 的扩展管理中更新。若通过解压安装，可用本分支的文件更新扩展目录。

十人上限由房间服务执行。房主可从 [房间服务源码与更新说明](https://github.com/xun556/st-multiplayer-extension/tree/room-server) 获取 0.1.1 服务端，重新构建并重启房间服务。
