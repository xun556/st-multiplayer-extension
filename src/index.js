import { StmpClient } from './client.js';
import { STAdapter } from './stAdapter.js';
import { runStmpProbe } from './probe.js';

const stmpClient = new StmpClient();

globalThis.stmpGenerateInterceptor = function stmpGenerateInterceptor(_chat, _contextSize, abort, type) {
  if (!stmpClient.adapter.isRoomChatCurrent()) return;
  if (stmpClient.adapter.consumeGenerationPermission(type)) return;
  abort(true);
  stmpClient.notify({ error: '联机聊天由房间回合推进，请先提交行动。' });
};

function mountPanel() {
  const doc = globalThis.document;
  if (!doc || doc.getElementById('stmp-root')) return;
  const container = doc.createElement('section');
  container.id = 'stmp-root';
  container.className = 'stmp-container';
  container.innerHTML = `
    <details open>
      <summary>多人联机</summary>
      <div class="stmp-body">
        <div class="stmp-section" id="stmp-connect-section">
          <label>房间服务 WS/WSS<input class="stmp-input" id="stmp-ws-url" value="ws://127.0.0.1:8787"></label>
          <label>显示名<input class="stmp-input" id="stmp-display-name" maxlength="60"></label>
          <label><input id="stmp-share-persona" type="checkbox"> 共享当前 Persona 的名称和描述</label>
          <label>房间名称<input class="stmp-input" id="stmp-room-name" maxlength="80" value="联机冒险房间"></label>
          <label>房间密码（可选）<input class="stmp-input" id="stmp-password" type="password" autocomplete="off" maxlength="128"></label>
          <div class="stmp-row">
            <button type="button" class="stmp-btn" id="stmp-create-btn">创建房间</button>
            <input class="stmp-input" id="stmp-invite-input" aria-label="邀请码" placeholder="邀请码">
            <button type="button" class="stmp-btn" id="stmp-join-btn">加入</button>
          </div>
          <label>导入剧情存档（新房间）<input type="file" id="stmp-import-file" accept="application/json,.json"></label>
          <button type="button" class="stmp-btn" id="stmp-import-btn">从存档开房</button>
        </div>
        <div class="stmp-section stmp-hidden" id="stmp-room-section">
          <div class="stmp-status-bar" id="stmp-status-bar" role="status"></div>
          <div class="stmp-members" id="stmp-members"></div>
          <div class="stmp-composer" id="stmp-composer" hidden>
            <span class="stmp-composer-status" id="stmp-composer-status" role="status"></span>
            <div class="stmp-composer-actions">
              <button type="button" class="stmp-btn stmp-btn-sm" id="stmp-unready-btn">撤回</button>
              <button type="button" class="stmp-btn stmp-btn-sm" id="stmp-pass-btn">跳过本轮</button>
            </div>
          </div>
          <div class="stmp-row">
            <button type="button" class="stmp-btn" id="stmp-sync-btn">返回联机聊天 / 重新同步</button>
            <button type="button" class="stmp-btn stmp-btn-danger" id="stmp-leave-btn">退出房间</button>
          </div>
          <label><input id="stmp-opt-in" type="checkbox"> 授权本地 API 为房间生成</label>
          <label>分享头像 <input type="file" id="stmp-avatar" accept="image/png,image/jpeg,image/webp"></label>
          <details id="stmp-story-panel">
            <summary>剧情包</summary>
            <div id="stmp-story-status" class="stmp-status-bar" role="status"></div>
            <div id="stmp-story-diff" class="stmp-members"></div>
            <div class="stmp-row">
              <button type="button" class="stmp-btn" id="stmp-story-publish">发布当前剧情包</button>
              <button type="button" class="stmp-btn" id="stmp-story-check">检查本地配置</button>
              <button type="button" class="stmp-btn" id="stmp-story-import">确认导入</button>
            </div>
          </details>
          <details>
            <summary>场外聊天</summary>
            <div class="stmp-log" id="stmp-ooc-log"></div>
            <label>场外消息<input class="stmp-input" id="stmp-ooc-input" maxlength="4000"></label>
            <button type="button" class="stmp-btn" id="stmp-ooc-send">发送场外消息</button>
          </details>
          <details>
            <summary>场景历史</summary>
            <label>场景<select class="stmp-input" id="stmp-view-scene"></select></label>
            <button type="button" class="stmp-btn" id="stmp-scene-request">申请移动到所选场景</button>
            <div class="stmp-log" id="stmp-scene-history"></div>
          </details>
          <details id="stmp-host-tools">
            <summary>房主控制</summary>
            <div class="stmp-section">
              <div class="stmp-row">
                <button type="button" class="stmp-btn" id="stmp-start">开始游戏</button>
                <button type="button" class="stmp-btn" id="stmp-pause">暂停</button>
                <button type="button" class="stmp-btn" id="stmp-resume">继续</button>
                <button type="button" class="stmp-btn" id="stmp-cancel">停止生成</button>
                <button type="button" class="stmp-btn" id="stmp-retry">重试生成</button>
                <button type="button" class="stmp-btn" id="stmp-reopen">退回收集</button>
                <button type="button" class="stmp-btn" id="stmp-force-lock">跳过未准备成员</button>
              </div>
              <div class="stmp-row">
                <button type="button" class="stmp-btn" id="stmp-lock">锁房</button>
                <button type="button" class="stmp-btn" id="stmp-rotate">轮换邀请码</button>
                <button type="button" class="stmp-btn" id="stmp-export">导出存档</button>
              </div>
              <label>成员<select class="stmp-input" id="stmp-target-member"></select></label>
              <div class="stmp-row">
                <button type="button" class="stmp-btn" id="stmp-force-pass">跳过该成员</button>
                <button type="button" class="stmp-btn" id="stmp-transfer">转移房主</button>
                <button type="button" class="stmp-btn" id="stmp-kick">移出成员</button>
              </div>
              <label>API 模式<select class="stmp-input" id="stmp-api-mode">
                <option value="host">房主</option><option value="assigned">指定玩家</option><option value="round_robin">轮换</option>
              </select></label>
              <label>回合模式<select class="stmp-input" id="stmp-turn-mode"><option value="all">全员</option><option value="ai_directed">AI 指定下一轮成员</option></select></label>
              <label><input id="stmp-allow-split" type="checkbox"> 允许分头行动</label>
              <label>变量同步<select class="stmp-input" id="stmp-mvu-mode">
                <option value="none">关闭</option><option value="mvu">MVU</option><option value="mvu-zod">MVU-Zod</option>
              </select></label>
              <label>回合限时（秒，0 为不限时）<input class="stmp-input" id="stmp-timeout" type="number" min="0" max="3600"></label>
              <label>房主断线宽限（秒）<input class="stmp-input" id="stmp-grace" type="number" min="10" max="1800"></label>
              <button type="button" class="stmp-btn" id="stmp-config">保存回合与 API 设置</button>
              <label>新场景名称<input class="stmp-input" id="stmp-scene-name" maxlength="80"></label>
              <button type="button" class="stmp-btn" id="stmp-scene-create">创建场景</button>
              <label>目标场景<select class="stmp-input" id="stmp-target-scene"></select></label>
              <label>合并来源场景<select class="stmp-input" id="stmp-source-scene"></select></label>
              <div class="stmp-row">
                <button type="button" class="stmp-btn" id="stmp-scene-move">移动所选成员</button>
                <button type="button" class="stmp-btn" id="stmp-scene-approve">批准移动申请</button>
                <button type="button" class="stmp-btn" id="stmp-scene-rename">按上方名称重命名目标</button>
                <button type="button" class="stmp-btn" id="stmp-scene-merge">合并场景</button>
              </div>
            </div>
          </details>
          <details id="stmp-dm">
            <summary>生成诊断</summary>
            <pre class="stmp-log" id="stmp-dm-log"></pre>
          </details>
        </div>
        <div class="stmp-error" id="stmp-error" role="alert"></div>
        <div class="stmp-row"><button type="button" class="stmp-btn stmp-btn-sm" id="stmp-probe-btn">运行环境探针</button></div>
      </div>
    </details>`;
  (doc.querySelector('#extensions_settings2') || doc.body).appendChild(container);

  const $ = (name) => doc.getElementById('stmp-' + name);
  const bind = (id, handler, event = 'click') => $(id).addEventListener(event, async () => {
    $('error').textContent = '';
    try { await handler(); } catch (error) { stmpClient.notify({ error: error.message }); }
  });
  const send = (type, payload) => stmpClient.send(type, payload);
  const updateSelect = (select, items) => {
    const previous = select.value;
    select.replaceChildren(...items.map(([value, label]) => new Option(label, value)));
    if (items.some(([value]) => value === previous)) select.value = previous;
  };
  const roundDetails = () => {
    const { roundId, revision } = stmpClient.snapshot.round;
    return { roundId, revision };
  };
  const showRows = (parent, lines) => parent.replaceChildren(...lines.map((line) => {
    const row = doc.createElement('div');
    row.className = 'stmp-member';
    row.textContent = line;
    return row;
  }));
  const avatars = new Map();
  let avatarRoom;
  const attachAvatar = async (row, assetId) => {
    if (!/^[a-f0-9]{64}$/.test(assetId)) return;
    const cache = avatars;
    const room = avatarRoom;
    if (!cache.has(assetId)) cache.set(assetId, stmpClient.roomFile('assets', '/' + assetId)
      .then((response) => response.blob()).then((blob) => {
        if (room === avatarRoom) return URL.createObjectURL(blob);
      }).catch(() => undefined));
    const url = await cache.get(assetId);
    if (room !== avatarRoom || !url || !row?.isConnected) return;
    const image = doc.createElement('img');
    image.className = 'stmp-avatar';
    image.alt = '';
    image.src = url;
    row.prepend(image);
  };
  const labels = { LOBBY: '准备室', COLLECTING: '收集行动', GENERATING: '生成中', PAUSED: '已暂停', FAILED: '生成失败' };
  const actionLabels = { submitted: '已准备', passed: '已跳过', pending: '待提交' };
  const apiLabels = { host: '房主 API', assigned: '指定玩家 API', round_robin: '轮换 API' };
  let configKey;
  let submitting = false;
  let composerForm;
  let composerStateKey;
  let composerError = '';
  let storyPreview;
  let storyBusy = false;
  let storyImporting = false;
  const actionIssue = () => {
    if (!stmpClient.snapshot || !stmpClient.adapter.isRoomChatCurrent()) return '请切回联机聊天';
    if (!stmpClient.connected) return '连接中断，草稿已保留';
    if (stmpClient.syncing || storyImporting) return '正在同步，草稿已保留';
    const { round } = stmpClient.snapshot;
    const roundIssues = { LOBBY: '等待房主开始游戏', GENERATING: '正在生成，下一轮可以发送', PAUSED: '房间已暂停', FAILED: '等待房主处理生成失败' };
    if (round.state !== 'COLLECTING') return roundIssues[round.state] ?? '本轮已锁定，草稿已保留';
    return round.eligibleMemberIds.includes(stmpClient.memberId) ? '' : '当前轮次无需你行动';
  };
  const renderComposer = () => {
    const snap = stmpClient.snapshot;
    const active = Boolean(snap && stmpClient.adapter.isRoomChatCurrent());
    const bar = $('composer');
    const form = active ? doc.getElementById('send_form') : null;
    if (form !== composerForm) {
      composerForm?.classList.remove('stmp-composer-active');
      composerForm = form;
      if (form) {
        form.classList.add('stmp-composer-active');
        form.before(bar);
      } else {
        $('room-section').prepend(bar);
      }
    }
    bar.hidden = !active;
    if (!active) {
      composerError = '';
      composerStateKey = undefined;
      return;
    }
    const { round } = snap;
    const key = JSON.stringify([snap.roomId, round.roundId, round.state, stmpClient.connected, stmpClient.syncing]);
    if (key !== composerStateKey) composerError = '';
    composerStateKey = key;
    const mine = round.actions[stmpClient.memberId]?.status;
    const issue = actionIssue();
    const counts = round.eligibleMemberIds.filter((id) => ['submitted', 'passed'].includes(round.actions[id]?.status)).length;
    const status = composerError || (submitting ? '正在提交…' : issue) ||
      (mine === 'submitted' ? '行动已提交，再次发送可更新' : mine === 'passed' ? '已跳过，再次发送可提交行动' : '在下方输入行动，点发送提交');
    const message = `第 ${round.roundId} 轮 · ${counts}/${round.eligibleMemberIds.length} 已准备 · ${status}`;
    if ($('composer-status').textContent !== message) $('composer-status').textContent = message;
    bar.classList.toggle('stmp-composer-error', Boolean(composerError));
    $('pass-btn').disabled = Boolean(issue) || submitting || mine === 'passed';
    $('unready-btn').disabled = Boolean(issue) || submitting || !['submitted', 'passed'].includes(mine);
  };
  const renderStory = (snap, member, host, ready) => {
    const bundleHash = snap.config.storyBundleHash;
    const published = Boolean(bundleHash);
    if (storyPreview && (storyPreview.roomId !== snap.roomId || storyPreview.hash !== bundleHash)) storyPreview = undefined;
    const waiting = published ? snap.members.filter((item) =>
      item.connected && item.memberId !== snap.hostMemberId && item.storyBundleHash !== bundleHash) : [];
    const panel = $('story-panel');
    if (published && panel.dataset.bundle !== bundleHash) panel.open = true;
    panel.dataset.bundle = bundleHash ?? '';
    panel.hidden = !host && !published;
    $('story-status').textContent = storyBusy ? '正在处理剧情包…'
      : !published ? '可发布当前角色卡、绑定世界书、聊天补全预设和生成正则'
      : host && snap.round.state === 'LOBBY' && waiting.length ? '等待校验 · ' + waiting.map((item) => item.displayName).join('、')
      : host && snap.round.state === 'LOBBY' ? '在线玩家已完成剧情包校验'
      : member?.storyBundleHash === bundleHash ? '本地配置已通过校验'
      : '已发布 · ' + snap.config.storyConfig?.characterName;
    showRows($('story-diff'), storyPreview?.result.rows ?? []);
    $('story-publish').hidden = !host || snap.round.state !== 'LOBBY';
    $('story-check').hidden = !published;
    $('story-import').hidden = !storyPreview || storyPreview.result.matched || snap.round.state !== 'LOBBY';
    for (const id of ['story-publish', 'story-check', 'story-import']) $(id).disabled = storyBusy || !ready;
    return waiting.length === 0;
  };
  const renderCountdown = () => {
    const snap = stmpClient.snapshot;
    if (!snap) return;
    const { round } = snap;
    const ready = round.eligibleMemberIds.filter((id) => ['submitted', 'passed'].includes(round.actions[id]?.status)).length;
    const executorId = round.executorMemberId ?? (snap.config.apiMode === 'host' ? snap.hostMemberId : snap.config.assignedExecutorId);
    const executor = snap.members.find((member) => member.memberId === executorId);
    const deadline = snap.hostGraceDeadlineAt ?? round.deadlineAt;
    const seconds = deadline ? Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) : null;
    const connection = !stmpClient.connected ? '连接中断，正在重连' : stmpClient.syncing ? '正在同步' : '已连接';
    $('status-bar').textContent = [
      snap.name, connection, labels[round.state] ?? round.state,
      '回合 ' + round.roundId + ' · 准备 ' + ready + '/' + round.eligibleMemberIds.length,
      snap.inviteCode ? '邀请码 ' + snap.inviteCode : '',
      snap.locked ? '已锁房' : '',
      seconds === null ? '' : (snap.hostGraceDeadlineAt ? '房主重连 ' : '剩余 ') + seconds + ' 秒',
      apiLabels[snap.config.apiMode] + (executor ? ' · ' + [executor.displayName, executor.api.providerLabel, executor.api.modelLabel].filter(Boolean).join(' / ') : ''),
      round.lastError,
    ].filter(Boolean).join(' ｜ ');
  };
  const render = (extra = {}) => {
    if (extra.error) $('error').textContent = extra.error;
    if (extra.archive) {
      const url = URL.createObjectURL(new Blob([JSON.stringify(extra.archive, null, 2)], { type: 'application/json' }));
      const link = doc.createElement('a');
      link.href = url;
      link.download = stmpClient.roomId + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    const snap = stmpClient.snapshot;
    if (avatarRoom !== snap?.roomId) {
      for (const pending of avatars.values()) void pending.then((url) => { if (url) URL.revokeObjectURL(url); });
      avatars.clear();
      avatarRoom = snap?.roomId;
    }
    $('connect-section').classList.toggle('stmp-hidden', Boolean(snap));
    $('room-section').classList.toggle('stmp-hidden', !snap);
    renderComposer();
    if (!snap) {
      storyPreview = undefined;
      $('story-panel').dataset.bundle = '';
      return;
    }
    const { round } = snap;
    const member = snap.members.find((item) => item.memberId === stmpClient.memberId);
    const host = member?.memberId === snap.hostMemberId;
    const ready = stmpClient.connected && !stmpClient.syncing && !storyImporting && stmpClient.adapter.isRoomChatCurrent();
    $('opt-in').checked = member?.api.optIn ?? false;
    $('opt-in').disabled = !ready;
    $('avatar').disabled = !ready;
    $('ooc-send').disabled = !ready;
    $('host-tools').hidden = !host;
    for (const button of $('host-tools').querySelectorAll('button')) button.disabled = !ready;
    const storyReady = renderStory(snap, member, host, ready);
    const enabled = { start: round.state === 'LOBBY' && storyReady, pause: ['COLLECTING', 'GENERATING'].includes(round.state), resume: round.state === 'PAUSED', cancel: round.state === 'GENERATING', retry: round.state === 'FAILED', reopen: ['FAILED', 'PAUSED', 'GENERATING'].includes(round.state), 'force-lock': round.state === 'COLLECTING', 'force-pass': round.state === 'COLLECTING' };
    for (const [id, allowed] of Object.entries(enabled)) $(id).disabled = !ready || !allowed;
    $('lock').textContent = snap.locked ? '解锁房间' : '锁房';
    const sceneName = (id) => snap.scenes.find((scene) => scene.sceneId === id)?.name ?? id;
    showRows($('members'), snap.members.map((item) => {
      const action = round.actions[item.memberId];
      return [item.displayName, item.role === 'host' ? '房主' : '', item.persona.name, item.persona.description, sceneName(item.sceneId),
        item.connected ? '在线' : '离线', actionLabels[action?.status] ?? '等待下一轮', action?.status === 'submitted' ? action.content : '',
        snap.sceneMoveRequests?.[item.memberId] ? '申请前往 ' + sceneName(snap.sceneMoveRequests[item.memberId]) : '',
      ].filter(Boolean).join(' · ');
    }));
    snap.members.forEach((item, index) => void attachAvatar($('members').children[index], item.persona.avatarAssetId));
    showRows($('ooc-log'), snap.oocMessages.map((message) => message.authorLabel + ' · ' + message.content));
    const scenes = snap.scenes.map((scene) => [scene.sceneId, scene.name]);
    const historic = new Set(snap.messages.flatMap((message) => Object.keys(message.extra?.sceneOutputs ?? {})));
    const known = new Set(snap.scenes.map((scene) => scene.sceneId));
    const labelsByScene = new Map(snap.mergedScenes?.map((scene) => [scene.sceneId, scene.name]));
    updateSelect($('view-scene'), [['', '公共剧情'], ...scenes, ...[...historic].filter((id) => !known.has(id)).map((id) => [id, (labelsByScene.get(id) ?? id) + '（历史场景）'])]);
    const view = $('view-scene').value;
    $('scene-request').disabled = !ready || !known.has(view) || member?.sceneId === view;
    showRows($('scene-history'), snap.messages.filter((message) => message.role === 'assistant').flatMap((message) => {
      const content = view ? message.extra?.sceneOutputs?.[view] : message.extra?.publicContent ?? message.content;
      return content ? ['第 ' + message.roundId + ' 轮 · ' + content] : [];
    }));
    updateSelect($('target-member'), snap.members.map((item) => [item.memberId, item.displayName]));
    updateSelect($('target-scene'), scenes);
    updateSelect($('source-scene'), scenes);
    const nextKey = snap.roomId + '/' + snap.config.configRevision;
    if (nextKey !== configKey) {
      configKey = nextKey;
      $('api-mode').value = snap.config.apiMode;
      $('turn-mode').value = snap.config.turnMode;
      $('allow-split').checked = snap.config.allowSceneSplit;
      $('mvu-mode').value = snap.latestVariables?.mvuMode ?? snap.config.storyConfig?.mvuMode ?? 'none';
      $('timeout').value = snap.config.roundTimeoutSec;
      $('grace').value = snap.config.hostGraceSec;
      if (snap.config.assignedExecutorId) $('target-member').value = snap.config.assignedExecutorId;
    }
    $('dm').hidden = !host && round.executorMemberId !== stmpClient.memberId;
    $('dm-log').textContent = [round.state, round.lastError, stmpClient.lastPrompt, snap.messages.at(-1)?.content].filter(Boolean).join('\n\n');
    renderCountdown();
  };

  const enter = async (create, archive) => {
    stmpClient.adapter.assertChatAvailable();
    $('create-btn').disabled = true;
    $('join-btn').disabled = true;
    $('import-btn').disabled = true;
    try {
      const name = $('display-name').value.trim() || (create ? '房主' : '玩家');
      await stmpClient.connect($('ws-url').value.trim());
      const common = {
        displayName: name,
        password: $('password').value || undefined,
        persona: $('share-persona').checked ? stmpClient.adapter.readCurrentPersona() : { name, description: '' },
        api: { optIn: false },
        capabilities: stmpClient.adapter.detectCapabilities(),
      };
      const options = create
        ? { ...common, roomName: $('room-name').value.trim() || '联机冒险房间', archive }
        : { ...common, inviteCode: $('invite-input').value.trim() };
      if (archive) await stmpClient.importArchive(options);
      else await stmpClient.request(create ? 'room.create' : 'room.join', options, 'room.joined');
    } finally {
      $('create-btn').disabled = false;
      $('join-btn').disabled = false;
      $('import-btn').disabled = false;
    }
  };

  const submit = async () => {
    if (submitting) return;
    const issue = actionIssue();
    if (issue) throw new Error(issue);
    const textarea = doc.getElementById('send_textarea');
    const draft = textarea?.value;
    const content = draft?.trim();
    if (!content) throw new Error('请先输入行动');
    if (content.length > 16000) throw new Error('行动最多 16000 字符，草稿已保留');
    const session = stmpClient.sessionVersion;
    composerError = '';
    submitting = true;
    renderComposer();
    try {
      await stmpClient.request('round.submit', { ...roundDetails(), content }, 'round.accepted');
      if (stmpClient.sessionVersion === session && stmpClient.adapter.isRoomChatCurrent() && textarea.value === draft) {
        textarea.value = '';
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } finally {
      submitting = false;
      renderComposer();
    }
  };
  bind('create-btn', () => enter(true));
  bind('join-btn', () => enter(false));
  bind('import-btn', async () => {
    const file = $('import-file').files?.[0];
    if (!file || file.size > 63 * 1024 * 1024) throw new Error('请选择不超过 63 MiB 的联机 JSON 存档');
    if (!globalThis.confirm('将从已提交剧情与最后变量快照创建新房间。确认导入？')) return;
    await enter(true, JSON.parse(await file.text()));
  });
  bind('pass-btn', () => send('round.pass', roundDetails()));
  bind('unready-btn', () => {
    const action = stmpClient.snapshot.round.actions[stmpClient.memberId];
    const textarea = doc.getElementById('send_textarea');
    send('round.unready', roundDetails());
    if (textarea && !textarea.value && action?.content) {
      textarea.value = action.content;
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
    composerError = '';
    textarea?.focus();
    renderComposer();
  });
  bind('sync-btn', () => stmpClient.connected ? stmpClient.requestSnapshot() : stmpClient.reconnect());
  bind('leave-btn', async () => {
    if (stmpClient.snapshot.hostMemberId === stmpClient.memberId && !globalThis.confirm('房主退出会解散房间。要退出吗？')) return;
    if (stmpClient.connected) send('room.leave');
    else await stmpClient.leaveLocal();
  });
  bind('opt-in', async () => {
    const api = stmpClient.adapter.readApiCapability($('opt-in').checked);
    if (api.optIn) api.contextHash = (await stmpClient.adapter.readStoryContext()).contextHash;
    send('member.update', { api });
  }, 'change');
  bind('avatar', async () => {
    const file = $('avatar').files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) throw new Error('头像不得超过 2 MiB');
    const response = await stmpClient.roomFile('assets', '', { method: 'POST', body: file, headers: { 'Content-Type': file.type } });
    const { assetId } = await response.json();
    const member = stmpClient.snapshot?.members.find((item) => item.memberId === stmpClient.memberId);
    if (member) send('member.update', { persona: { ...member.persona, avatarAssetId: assetId } });
    $('avatar').value = '';
  }, 'change');
  bind('ooc-send', () => {
    const content = $('ooc-input').value.trim();
    if (content) send('ooc.send', { content });
    $('ooc-input').value = '';
  });
  bind('view-scene', render, 'change');
  const operateStory = async (operation) => {
    if (storyBusy) return;
    storyBusy = true;
    render();
    try {
      await operation();
    } finally {
      storyBusy = false;
      render();
    }
  };
  bind('story-publish', () => operateStory(async () => {
    const roomId = stmpClient.roomId;
    const bundle = await stmpClient.adapter.buildStoryBundle($('mvu-mode').value);
    if (!globalThis.confirm(`将向房间成员分享「${bundle.card.name}」的剧情包，包括角色卡文本、绑定世界书、生成正则和聊天补全预设。确认发布？`)) return;
    if (stmpClient.roomId !== roomId || stmpClient.snapshot?.hostMemberId !== stmpClient.memberId) throw new Error('房间或房主已变化');
    await stmpClient.publishStoryBundle(bundle);
    $('story-panel').open = true;
  }));
  bind('story-check', () => operateStory(async () => {
    const preview = await stmpClient.readStoryBundle();
    const result = await stmpClient.adapter.inspectStoryBundle(preview.bundle);
    preview.assertCurrent();
    storyPreview = { ...preview, result };
    stmpClient.acknowledgeStoryBundle(preview.hash, result.matched);
  }));
  bind('story-import', () => operateStory(async () => {
    const preview = storyPreview;
    if (!preview || stmpClient.snapshot?.round.state !== 'LOBBY') throw new Error('请在准备室检查并导入剧情包');
    preview.assertCurrent();
    if (!globalThis.confirm(`导入房主发布的「${preview.bundle.card.name}」，并为当前联机聊天使用该角色卡和预设？随包提供的生成正则会在该角色卡上启用。`)) return;
    const assertCurrent = () => {
      preview.assertCurrent();
      if (stmpClient.snapshot.round.state !== 'LOBBY') throw new Error('房间已开局，请先重新检查剧情配置');
    };
    storyImporting = true;
    render();
    try {
      const result = await stmpClient.adapter.installStoryBundle(preview.bundle, preview.hash, preview.roomId, assertCurrent);
      await stmpClient.syncChat();
      assertCurrent();
      storyPreview = { ...preview, result };
      stmpClient.persistSession();
      stmpClient.acknowledgeStoryBundle(preview.hash, result.matched);
    } finally {
      storyImporting = false;
    }
  }));
  bind('start', async () => {
    const storyConfig = { ...await stmpClient.adapter.readStoryContext(), mvuMode: $('mvu-mode').value };
    const current = stmpClient.snapshot.config;
    if (current.storyBundleHash) {
      if (current.storyConfig.contextHash !== storyConfig.contextHash || current.storyConfig.mvuMode !== storyConfig.mvuMode) {
        throw new Error('房主当前配置已变化，请重新发布剧情包后开局');
      }
    } else {
      send('config.update', { storyConfig });
    }
    send('room.start');
  });
  bind('export', async () => render({ archive: await (await stmpClient.roomFile('archives')).json() }));
  for (const [id, type] of Object.entries({ pause: 'room.pause', resume: 'room.resume_game', reopen: 'round.reopen', rotate: 'room.rotate_invite' })) {
    bind(id, () => send(type));
  }
  bind('cancel', () => send('generation.cancel', { ...roundDetails(), generationId: stmpClient.snapshot.round.generationId, reason: '房主停止了生成' }));
  bind('retry', () => {
    if (globalThis.confirm('上次生成可能已经计费，重试会发出新的 API 请求。确认重试？')) send('round.retry');
  });
  bind('lock', () => send('room.lock', { locked: !stmpClient.snapshot.locked }));
  bind('force-lock', () => send('round.force_lock', roundDetails()));
  bind('force-pass', () => send('round.force_pass', { ...roundDetails(), targetMemberId: $('target-member').value }));
  bind('transfer', () => send('room.transfer_host', { memberId: $('target-member').value }));
  bind('kick', () => send('room.kick', { memberId: $('target-member').value }));
  bind('config', async () => send('config.update', {
    apiMode: $('api-mode').value,
    assignedExecutorId: $('api-mode').value === 'assigned' ? $('target-member').value : null,
    turnMode: $('turn-mode').value,
    allowSceneSplit: $('allow-split').checked,
    roundTimeoutSec: Number($('timeout').value),
    hostGraceSec: Number($('grace').value),
    storyConfig: { ...await stmpClient.adapter.readStoryContext(), mvuMode: $('mvu-mode').value },
  }));
  bind('scene-create', () => send('scene.create', { name: $('scene-name').value.trim() }));
  bind('scene-move', () => send('scene.move', { memberId: $('target-member').value, targetSceneId: $('target-scene').value }));
  bind('scene-request', () => send('scene.request_move', { targetSceneId: $('view-scene').value }));
  bind('scene-approve', () => {
    const memberId = $('target-member').value;
    const targetSceneId = stmpClient.snapshot.sceneMoveRequests?.[memberId];
    if (!targetSceneId) throw new Error('所选成员没有场景移动申请');
    send('scene.move', { memberId, targetSceneId });
  });
  bind('scene-rename', () => send('scene.rename', { sceneId: $('target-scene').value, name: $('scene-name').value.trim() }));
  bind('scene-merge', () => send('scene.merge', { sourceSceneId: $('source-scene').value, targetSceneId: $('target-scene').value }));
  bind('probe-btn', () => {
    const report = runStmpProbe(globalThis);
    console.log('[STMP Probe]', report);
    $('error').textContent = '探针完成 · ST ' + report.sillyTavern.present + ' · 酒馆助手 ' + report.tavernHelper.present + ' · MVU ' + report.mvu.present;
  });

  const capture = (event) => {
    if (!stmpClient.adapter.isRoomChatCurrent()) return;
    const target = event.target;
    const typing = event.type === 'keydown' && event.key === 'Enter' && target?.id === 'send_textarea' &&
      !event.shiftKey && !event.altKey && !event.metaKey && !event.isComposing && event.keyCode !== 229 &&
      stmpClient.adapter.getContext()?.shouldSendOnEnter?.();
    const clicking = event.type === 'click' && target?.closest?.('#send_but');
    const formSubmit = event.type === 'submit' && target?.id === 'send_form';
    const editing = event.type === 'click' && target?.closest?.('#option_regenerate, #option_continue, #option_delete_mes, .mes_edit, .swipe_left, .swipe_right');
    if (!typing && !clicking && !formSubmit && !editing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;
    if (editing) {
      stmpClient.notify({ error: '联机聊天楼层由房间维护。' });
      return;
    }
    const session = stmpClient.sessionVersion;
    void submit().catch((error) => {
      if (stmpClient.sessionVersion !== session) return;
      composerError = error.message;
      renderComposer();
    });
  };
  stmpClient.onChange(render);
  doc.addEventListener('click', capture, true);
  doc.addEventListener('keydown', capture, true);
  doc.addEventListener('submit', capture, true);
  doc.addEventListener('input', (event) => {
    if (event.target?.id !== 'send_textarea' || !composerError) return;
    composerError = '';
    renderComposer();
  });
  setInterval(renderCountdown, 1000);
  const ctx = stmpClient.adapter.getContext();
  const events = ctx?.eventTypes ?? ctx?.event_types;
  for (const event of [events?.MESSAGE_EDITED, events?.MESSAGE_DELETED, events?.MESSAGE_SWIPED, events?.MESSAGE_SENT, events?.MESSAGE_RECEIVED]) {
    if (!event) continue;
    ctx.eventSource.on(event, () => {
      if (!storyImporting && !stmpClient.syncing && stmpClient.adapter.isRoomChatCurrent() &&
          !stmpClient.adapter.isApplyingRemoteCommit && !stmpClient.generation) {
        stmpClient.requestSnapshot();
      }
    });
  }
  if (events?.CHAT_CHANGED) ctx.eventSource.on(events.CHAT_CHANGED, () => {
    queueMicrotask(() => {
      if (!stmpClient.adapter.isRoomChatCurrent()) stmpClient.cancelGeneration();
      render();
    });
  });
  if (ctx?.chatId) void stmpClient.restore();
  else if (events?.APP_READY) ctx.eventSource.once(events.APP_READY, () => void stmpClient.restore());
}

if (globalThis.document?.readyState === 'loading') {
  globalThis.document.addEventListener('DOMContentLoaded', mountPanel, { once: true });
} else {
  mountPanel();
}

export { stmpClient, STAdapter, runStmpProbe };
