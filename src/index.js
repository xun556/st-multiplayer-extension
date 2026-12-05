import { StmpClient } from './client.js';
import { STAdapter, sceneHistoryBody } from './stAdapter.js';
import { runStmpProbe } from './probe.js';
import { builtInScenarios, loadBuiltInScenario } from './builtInScenarios.js';

const stmpClient = new StmpClient();

function roomEndpoint(value) {
  let url;
  try { url = new URL(value.trim()); } catch { /* Show the same validation feedback for any malformed address. */ }
  if (!url || !['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('请输入有效的 ws:// 或 wss:// 房间服务地址');
  }
  return url;
}

function startIssues(snap, mvuMode) {
  const { members, config, hostMemberId } = snap;
  const online = members.filter((member) => member.connected);
  const issues = [];
  if (online.length < 2) issues.push('还需要至少两位在线玩家');

  const chosenId = config.apiMode === 'host' ? hostMemberId : config.assignedExecutorId;
  const chosen = members.find((member) => member.memberId === chosenId);
  const candidates = config.apiMode === 'round_robin' ? online : chosen?.connected ? [chosen] : [];
  const authorized = candidates.filter((member) => member.api.optIn);
  if (!authorized.length) {
    issues.push(chosen ? `${chosen.displayName}需在线并授权本地 API` : config.apiMode === 'assigned'
      ? '房主需指定一位在线的 API 执行者' : '至少一位在线玩家需授权本地 API');
  } else if (config.storyBundleHash && !authorized.some((member) => member.api.contextHash === config.storyConfig?.contextHash)) {
    issues.push(`API 执行者 ${authorized.map((member) => member.displayName).join('、')} 需校验剧情配置并刷新 API 授权`);
  }
  const waiting = config.storyBundleHash ? online.filter((member) =>
    member.memberId !== hostMemberId && member.storyBundleHash !== config.storyBundleHash) : [];
  if (waiting.length) issues.push(`${waiting.map((member) => member.displayName).join('、')}需打开「剧情包」检查本地配置`);
  if (mvuMode !== 'none') {
    const missing = members.filter((member) => !member.capabilities?.mvuMode || member.capabilities.mvuMode === 'none');
    if (missing.length) issues.push(`${missing.map((member) => member.displayName).join('、')}需载入 MVU 后重新加入`);
  }
  return issues;
}

globalThis.stmpGenerateInterceptor = function stmpGenerateInterceptor(_chat, _contextSize, abort, type) {
  if (!stmpClient.adapter.isRoomChatCurrent()) return;
  if (stmpClient.adapter.consumeGenerationPermission(type)) return;
  abort(true);
  stmpClient.notify({ error: '联机聊天由房间回合推进，请先提交行动。' });
};

function mountOocOverlay(doc) {
  const overlay = doc.createElement('div');
  overlay.className = 'stmp-ooc-overlay';
  overlay.hidden = true;
  overlay.setAttribute('aria-hidden', 'true');
  overlay.setAttribute('popover', 'manual');
  const lanes = Array.from({ length: 3 }, () => {
    const lane = doc.createElement('div');
    lane.className = 'stmp-ooc-lane';
    return lane;
  });
  overlay.append(...lanes);
  doc.body.append(overlay);

  const pending = [];
  const hide = () => {
    overlay.hidePopover?.();
    overlay.hidden = true;
  };
  const showNext = () => {
    const lane = lanes.find((row) => !row.firstChild);
    if (!lane || !pending.length) return;
    const { authorLabel, content } = pending.shift();
    const item = doc.createElement('div');
    item.className = 'stmp-ooc-bullet';
    const author = doc.createElement('strong');
    author.textContent = `${authorLabel}：`;
    const body = doc.createElement('span');
    body.textContent = content;
    item.append(author, body);
    item.addEventListener('animationend', () => {
      item.remove();
      showNext();
      if (lanes.every((row) => !row.firstChild)) hide();
    }, { once: true });
    if (overlay.hidden) {
      overlay.hidden = false;
      overlay.showPopover?.();
    }
    lane.append(item);
  };

  return {
    push(message) {
      if (pending.length >= 12) pending.shift();
      pending.push(message);
      showNext();
    },
    clear() {
      if (overlay.hidden) return;
      pending.length = 0;
      for (const lane of lanes) lane.replaceChildren();
      hide();
    },
    raise() {
      if (overlay.hidden || !overlay.showPopover) return;
      overlay.hidePopover();
      overlay.showPopover();
    },
  };
}

function mountPanel() {
  const doc = globalThis.document;
  if (!doc || doc.getElementById('stmp-root')) return;
  const container = doc.createElement('dialog');
  container.id = 'stmp-root';
  container.className = 'stmp-container';
  container.setAttribute('aria-labelledby', 'stmp-title');
  container.setAttribute('closedby', 'any');
  container.innerHTML = `
      <header class="stmp-header">
        <div class="stmp-heading">
          <i class="stmp-heading-icon fa-solid fa-people-group" aria-hidden="true"></i>
          <h2 id="stmp-title">多人联机</h2>
        </div>
        <button type="button" class="stmp-btn stmp-icon-btn" id="stmp-close-panel" aria-label="关闭" title="关闭" autofocus>
          <i class="fa-solid fa-xmark" aria-hidden="true"></i>
        </button>
      </header>
      <div class="stmp-body">
        <div class="stmp-error" id="stmp-error" role="alert"></div>
        <div class="stmp-section" id="stmp-connect-section">
          <button type="button" class="stmp-btn stmp-btn-primary" id="stmp-return-room" hidden></button>
          <div class="stmp-card stmp-section">
            <label class="stmp-field">房间服务
              <input class="stmp-input stmp-mono" id="stmp-ws-url" value="ws://127.0.0.1:8787" inputmode="url" spellcheck="false">
            </label>
            <div class="stmp-fields">
              <label class="stmp-field">显示名<input class="stmp-input" id="stmp-display-name" maxlength="60"></label>
              <label class="stmp-field">房间密码 <small>可选</small><input class="stmp-input" id="stmp-password" type="password" autocomplete="off" maxlength="128"></label>
            </div>
            <label class="stmp-check"><input id="stmp-share-persona" type="checkbox"> 共享当前 Persona 的名称和描述</label>
          </div>
          <div class="stmp-fields stmp-connect-actions">
            <div class="stmp-card stmp-section">
              <label class="stmp-field">邀请码或邀请信息<input class="stmp-input stmp-mono" id="stmp-invite-input" placeholder="粘贴房主分享的邀请" spellcheck="false" autocapitalize="off"></label>
              <button type="button" class="stmp-btn stmp-btn-primary" id="stmp-join-btn">
                <i class="fa-solid fa-arrow-right-to-bracket" aria-hidden="true"></i> 加入房间
              </button>
            </div>
            <div class="stmp-card stmp-section">
              <label class="stmp-field">房间名称<input class="stmp-input" id="stmp-room-name" maxlength="80" value="联机冒险房间"></label>
              <label class="stmp-field">选择剧本<select class="stmp-input" id="stmp-builtin-scenario" aria-describedby="stmp-builtin-summary"></select></label>
              <div class="stmp-status-bar" id="stmp-builtin-summary" hidden></div>
              <button type="button" class="stmp-btn" id="stmp-create-btn">
                <i class="fa-solid fa-plus" aria-hidden="true"></i> 创建房间
              </button>
            </div>
          </div>
          <details class="stmp-fold">
            <summary><i class="fa-solid fa-box-archive" aria-hidden="true"></i> 从存档开房</summary>
            <div class="stmp-fold-body stmp-section">
              <label class="stmp-field">剧情存档<input class="stmp-input" type="file" id="stmp-import-file" accept="application/json,.json"></label>
              <div class="stmp-row"><button type="button" class="stmp-btn" id="stmp-import-btn">导入并创建房间</button></div>
            </div>
          </details>
        </div>
        <div class="stmp-section stmp-hidden" id="stmp-room-section">
          <section class="stmp-room-card stmp-section" id="stmp-status-bar" aria-labelledby="stmp-room-title">
            <div class="stmp-room-heading">
              <div class="stmp-room-identity">
                <h3 id="stmp-room-title"></h3>
                <div class="stmp-badges">
                  <span class="stmp-tag stmp-connection" id="stmp-connection"></span>
                  <span class="stmp-tag" id="stmp-phase"></span>
                  <span class="stmp-tag" id="stmp-locked" hidden>已锁房</span>
                </div>
              </div>
              <div class="stmp-invite" id="stmp-invite" hidden>
                <span>邀请码</span>
                <code id="stmp-invite-code"></code>
                <button type="button" class="stmp-btn stmp-btn-sm" id="stmp-copy-invite">复制邀请</button>
              </div>
            </div>
            <label class="stmp-field" id="stmp-invite-address-field" hidden>客机访问地址 <small>本机地址只适合在同一设备使用</small>
              <input class="stmp-input stmp-mono" id="stmp-invite-address" placeholder="ws://房主局域网地址:8787" spellcheck="false">
            </label>
            <label class="stmp-field" id="stmp-invite-copy-field" hidden>选择并复制邀请信息
              <input class="stmp-input stmp-mono" id="stmp-invite-copy-value" readonly>
            </label>
            <div id="stmp-invite-status" class="stmp-status-bar" role="status" hidden></div>
            <div class="stmp-room-progress">
              <div class="stmp-row">
                <span id="stmp-room-round"></span>
                <span id="stmp-room-ready"></span>
              </div>
              <progress id="stmp-room-progress" aria-label="回合准备进度"></progress>
            </div>
            <div class="stmp-room-meta">
              <span id="stmp-room-api"></span>
              <span id="stmp-room-time" hidden></span>
            </div>
            <div class="stmp-error" id="stmp-room-error" role="status"></div>
          </section>
          <div class="stmp-status-bar" id="stmp-start-checks" role="status" hidden></div>
          <div class="stmp-row stmp-room-actions">
            <button type="button" class="stmp-btn stmp-btn-primary" id="stmp-start" hidden>
              <i class="fa-solid fa-play" aria-hidden="true"></i> 开始游戏
            </button>
            <button type="button" class="stmp-btn stmp-btn-primary" id="stmp-wake-room" hidden>恢复本局</button>
            <button type="button" class="stmp-btn" id="stmp-park-room" hidden>暂停留房</button>
            <button type="button" class="stmp-btn" id="stmp-step-away" hidden>回酒馆，稍后回来</button>
            <button type="button" class="stmp-btn" id="stmp-sync-btn">
              <i class="fa-solid fa-arrows-rotate" aria-hidden="true"></i> 返回聊天 / 同步
            </button>
            <button type="button" class="stmp-btn stmp-btn-danger" id="stmp-leave-btn">退出房间</button>
          </div>
          <section class="stmp-section" aria-labelledby="stmp-players-title">
            <h3 class="stmp-section-title" id="stmp-players-title">房间成员</h3>
            <ul class="stmp-members stmp-players" id="stmp-members"></ul>
          </section>
          <div class="stmp-composer" id="stmp-composer" hidden>
            <div class="stmp-composer-head">
              <i class="stmp-composer-icon fa-solid fa-people-group" aria-hidden="true"></i>
              <div class="stmp-composer-readout" id="stmp-composer-status" role="status">
                <div class="stmp-composer-round">
                  <strong id="stmp-composer-round"></strong>
                  <span id="stmp-composer-count"></span>
                </div>
                <span class="stmp-composer-hint" id="stmp-composer-hint"></span>
              </div>
              <div class="stmp-composer-actions">
                <button type="button" class="stmp-btn stmp-btn-sm" id="stmp-unready-btn">撤回</button>
                <button type="button" class="stmp-btn stmp-btn-sm" id="stmp-pass-btn">跳过本轮</button>
              </div>
            </div>
            <ul class="stmp-round-actions" id="stmp-round-actions" aria-label="本轮行动" aria-live="polite" hidden></ul>
          </div>
          <div class="stmp-card stmp-fields stmp-player-settings">
            <label class="stmp-check"><input id="stmp-opt-in" type="checkbox"> 授权本地 API 为房间生成</label>
            <label class="stmp-field">分享头像<input class="stmp-input" type="file" id="stmp-avatar" accept="image/png,image/jpeg,image/webp"></label>
          </div>
          <details class="stmp-fold" id="stmp-generation-settings">
            <summary><i class="fa-solid fa-sliders" aria-hidden="true"></i> 切换 API / 预设</summary>
            <div class="stmp-fold-body stmp-section">
              <div id="stmp-switch-status" class="stmp-status-bar" role="status"></div>
              <div class="stmp-row"><button type="button" class="stmp-btn" id="stmp-prepare-switch">暂停并切换</button></div>
              <label class="stmp-field">本地 API 连接<select class="stmp-input" id="stmp-connection-profile"></select></label>
              <div class="stmp-row">
                <button type="button" class="stmp-btn" id="stmp-switch-profile">切换连接</button>
                <button type="button" class="stmp-btn" id="stmp-refresh-api">刷新 API 状态</button>
              </div>
              <div class="stmp-section" id="stmp-room-preset-settings">
                <label class="stmp-field">房间聊天补全预设<select class="stmp-input" id="stmp-room-preset"></select></label>
                <div class="stmp-row"><button type="button" class="stmp-btn" id="stmp-switch-preset">应用并发布预设</button></div>
              </div>
            </div>
          </details>
          <details class="stmp-fold" id="stmp-story-panel">
            <summary><i class="fa-solid fa-book-open" aria-hidden="true"></i> 剧情包</summary>
            <div class="stmp-fold-body stmp-section">
              <div id="stmp-story-status" class="stmp-status-bar" role="status"></div>
              <div id="stmp-story-diff" class="stmp-members"></div>
              <div class="stmp-row">
                <button type="button" class="stmp-btn" id="stmp-story-publish">发布当前剧情包</button>
                <button type="button" class="stmp-btn" id="stmp-story-check">检查本地配置</button>
                <button type="button" class="stmp-btn stmp-btn-primary" id="stmp-story-import">确认导入</button>
              </div>
            </div>
          </details>
          <details class="stmp-fold">
            <summary><i class="fa-solid fa-comment-dots" aria-hidden="true"></i> 场外聊天</summary>
            <div class="stmp-fold-body stmp-section">
              <div class="stmp-log" id="stmp-ooc-log"></div>
              <label class="stmp-field">场外消息<input class="stmp-input" id="stmp-ooc-input" maxlength="4000"></label>
              <div class="stmp-row"><button type="button" class="stmp-btn" id="stmp-ooc-send">发送弹幕</button></div>
            </div>
          </details>
          <details class="stmp-fold">
            <summary><i class="fa-solid fa-map" aria-hidden="true"></i> 场景历史</summary>
            <div class="stmp-fold-body stmp-section">
              <label class="stmp-field">场景<select class="stmp-input" id="stmp-view-scene"></select></label>
              <div class="stmp-row"><button type="button" class="stmp-btn" id="stmp-scene-request">申请移动到所选场景</button></div>
              <div class="stmp-log" id="stmp-scene-history"></div>
            </div>
          </details>
          <details class="stmp-fold" id="stmp-host-tools">
            <summary><i class="fa-solid fa-sliders" aria-hidden="true"></i> 房主控制</summary>
            <div class="stmp-fold-body stmp-section">
              <h3 class="stmp-section-title">回合操作</h3>
              <div class="stmp-row">
                <button type="button" class="stmp-btn" id="stmp-pause">暂停</button>
                <button type="button" class="stmp-btn" id="stmp-resume">继续</button>
                <button type="button" class="stmp-btn" id="stmp-cancel">停止生成</button>
                <button type="button" class="stmp-btn" id="stmp-retry">重试生成</button>
                <button type="button" class="stmp-btn" id="stmp-reopen">退回收集</button>
                <button type="button" class="stmp-btn" id="stmp-force-lock">跳过未准备成员</button>
              </div>
              <h3 class="stmp-section-title">房间管理</h3>
              <div class="stmp-row">
                <button type="button" class="stmp-btn" id="stmp-lock">锁房</button>
                <button type="button" class="stmp-btn" id="stmp-rotate">轮换邀请码</button>
                <button type="button" class="stmp-btn" id="stmp-export">导出存档</button>
              </div>
              <h3 class="stmp-section-title">成员操作</h3>
              <label class="stmp-field">成员<select class="stmp-input" id="stmp-target-member"></select></label>
              <div class="stmp-row">
                <button type="button" class="stmp-btn" id="stmp-force-pass">跳过该成员</button>
                <button type="button" class="stmp-btn" id="stmp-transfer">转移房主</button>
                <button type="button" class="stmp-btn stmp-btn-danger" id="stmp-kick">移出成员</button>
              </div>
              <h3 class="stmp-section-title">API 与回合设置</h3>
              <div class="stmp-fields">
                <label class="stmp-field">API 模式<select class="stmp-input" id="stmp-api-mode">
                  <option value="host">房主</option><option value="assigned">指定玩家</option><option value="round_robin">轮换</option>
                </select></label>
                <label class="stmp-field" id="stmp-assigned-member-field" hidden>API 执行者<select class="stmp-input" id="stmp-assigned-member"></select></label>
                <label class="stmp-field">变量同步<select class="stmp-input" id="stmp-mvu-mode">
                  <option value="none">关闭</option><option value="mvu">MVU</option><option value="mvu-zod">MVU-Zod</option>
                </select></label>
                <label class="stmp-field">回合限时 <small>秒，0 为不限时</small><input class="stmp-input" id="stmp-timeout" type="number" min="0" max="3600"></label>
              </div>
              <details class="stmp-fold">
                <summary>高级回合设置</summary>
                <div class="stmp-fold-body stmp-fields">
                  <label class="stmp-field">回合模式<select class="stmp-input" id="stmp-turn-mode"><option value="all">全员</option><option value="ai_directed">AI 指定下一轮成员</option></select></label>
                  <label class="stmp-field">房主断线宽限 <small>秒</small><input class="stmp-input" id="stmp-grace" type="number" min="10" max="1800"></label>
                  <label class="stmp-check"><input id="stmp-allow-split" type="checkbox"> 允许分头行动</label>
                </div>
              </details>
              <div class="stmp-row"><button type="button" class="stmp-btn" id="stmp-config">保存回合与 API 设置</button></div>
              <details class="stmp-fold" id="stmp-scene-tools">
                <summary>场景管理</summary>
                <div class="stmp-fold-body stmp-section">
                  <label class="stmp-field">场景名称<input class="stmp-input" id="stmp-scene-name" maxlength="80"></label>
                  <div class="stmp-row"><button type="button" class="stmp-btn" id="stmp-scene-create">创建场景</button></div>
                  <div class="stmp-fields">
                    <label class="stmp-field">目标场景<select class="stmp-input" id="stmp-target-scene"></select></label>
                    <label class="stmp-field" id="stmp-source-scene-field">合并来源场景<select class="stmp-input" id="stmp-source-scene"></select></label>
                  </div>
                  <div class="stmp-row">
                    <button type="button" class="stmp-btn" id="stmp-scene-move">移动所选成员</button>
                    <button type="button" class="stmp-btn" id="stmp-scene-approve">批准移动申请</button>
                    <button type="button" class="stmp-btn" id="stmp-scene-rename">按上方名称重命名目标</button>
                    <button type="button" class="stmp-btn" id="stmp-scene-merge">合并场景</button>
                  </div>
                </div>
              </details>
            </div>
          </details>
        </div>
        <details class="stmp-fold">
          <summary><i class="fa-solid fa-stethoscope" aria-hidden="true"></i> 排障</summary>
          <div class="stmp-fold-body stmp-section">
            <div class="stmp-row"><button type="button" class="stmp-btn" id="stmp-probe-btn">运行环境探针</button></div>
            <details class="stmp-fold" id="stmp-dm" hidden>
              <summary><i class="fa-solid fa-terminal" aria-hidden="true"></i> 生成诊断</summary>
              <div class="stmp-fold-body">
                <pre class="stmp-log" id="stmp-dm-timing"></pre>
                <pre class="stmp-log" id="stmp-dm-log"></pre>
              </div>
            </details>
          </div>
        </details>
      </div>`;
  doc.body.appendChild(container);
  const oocOverlay = mountOocOverlay(doc);

  const { parent, trigger } = stmpClient.adapter.getRoomPanelMenu();
  const openPanel = (focusBack) => (event) => {
    event.preventDefault();
    render();
    container.showModal();
    oocOverlay.raise();
    lastOpenTrigger = focusBack;
  };
  let lastOpenTrigger = trigger;
  const entry = doc.createElement('a');
  entry.id = 'stmp-open-panel';
  entry.href = '#stmp-root';
  entry.setAttribute('aria-haspopup', 'dialog');
  entry.setAttribute('aria-controls', container.id);
  entry.innerHTML = '<i class="fa-solid fa-people-group" aria-hidden="true"></i><span>多人联机</span>';
  entry.className = trigger ? 'stmp-wand-entry' : 'menu_button';
  parent.appendChild(entry);
  entry.addEventListener('click', openPanel(trigger ?? entry));

  const topHolder = doc.getElementById('top-settings-holder');
  if (topHolder && !doc.getElementById('stmp-top-drawer')) {
    const topDrawer = doc.createElement('div');
    topDrawer.id = 'stmp-top-drawer';
    topDrawer.className = 'drawer';
    topDrawer.innerHTML = '<div class="drawer-toggle"><div id="stmp-top-open" class="drawer-icon fa-solid fa-people-group fa-fw closedIcon interactable" title="多人联机" tabindex="0" role="button" aria-label="多人联机" aria-haspopup="dialog" aria-controls="stmp-root"></div></div>';
    topHolder.appendChild(topDrawer);
    const topBtn = topDrawer.querySelector('#stmp-top-open');
    topBtn.addEventListener('click', openPanel(topBtn));
    topBtn.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') openPanel(topBtn)(event);
    });
  }
  container.addEventListener('close', () => (lastOpenTrigger ?? entry).focus({ preventScroll: true }));

  const $ = (name) => doc.getElementById('stmp-' + name);
  const setText = (id, value) => {
    const element = $(id);
    if (element.textContent !== value) element.textContent = value;
  };
  $('close-panel').addEventListener('click', () => container.close());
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
  const currentBuiltIn = () => builtInScenarios.find(({ id }) => id === $('builtin-scenario').value);
  const showBuiltInSummary = () => {
    const summary = currentBuiltIn()?.summary ?? '';
    setText('builtin-summary', summary);
    $('builtin-summary').hidden = !summary;
  };
  updateSelect($('builtin-scenario'), [['', '使用当前已打开的角色卡'], ...builtInScenarios.map(({ id, title }) => [id, title])]);
  showBuiltInSummary();

  let roomEntryBusy = false;
  const updateRoomEntryControls = () => {
    const disabled = roomEntryBusy || stmpClient.syncing || stmpClient.leaving;
    for (const id of ['create-btn', 'join-btn', 'import-btn', 'return-room', 'builtin-scenario']) {
      $(id).disabled = disabled;
    }
  };
  const assertNoRoom = () => {
    if (stmpClient.snapshot || stmpClient.syncing || stmpClient.leaving) throw new Error('正在切换房间或已在房间中');
  };
  const withRoomEntry = async (run) => {
    if (roomEntryBusy) return;
    assertNoRoom();
    roomEntryBusy = true;
    updateRoomEntryControls();
    try {
      await run();
    } finally {
      roomEntryBusy = false;
      updateRoomEntryControls();
    }
  };
  const roundDetails = () => {
    const { roundId, revision } = stmpClient.snapshot.round;
    return { roundId, revision };
  };
  const textElement = (tag, className, text = '') => {
    const element = doc.createElement(tag);
    element.className = className;
    element.textContent = text;
    return element;
  };
  const showRows = (parent, lines) => parent.replaceChildren(...lines.map((line) => textElement('div', 'stmp-member', line)));
  const avatars = new Map();
  let avatarRoom;
  const attachAvatar = async (avatar, assetId) => {
    if (!/^[a-f0-9]{64}$/.test(assetId)) return;
    const cache = avatars;
    const room = avatarRoom;
    if (!cache.has(assetId)) cache.set(assetId, stmpClient.roomFile('assets', '/' + assetId)
      .then((response) => response.blob()).then((blob) => {
        if (room === avatarRoom) return URL.createObjectURL(blob);
      }).catch(() => undefined));
    const url = await cache.get(assetId);
    if (room !== avatarRoom || !url || !avatar.isConnected) return;
    const image = doc.createElement('img');
    image.alt = '';
    image.src = url;
    avatar.replaceChildren(image);
  };
  const playerAvatar = (name, assetId) => {
    const initial = [...name.trim()][0] ?? '·';
    const avatar = textElement('div', 'stmp-avatar', initial);
    avatar.setAttribute('aria-hidden', 'true');
    void attachAvatar(avatar, assetId);
    return avatar;
  };
  const playerTone = (id) => id.charCodeAt(id.length - 1) % 4;
  const labels = { LOBBY: '准备室', COLLECTING: '收集行动', GENERATING: '生成中', PAUSED: '已暂停', FAILED: '生成失败' };
  const actionLabels = { submitted: '已准备', passed: '已跳过', pending: '待提交' };
  const apiLabels = { host: '房主 API', assigned: '指定玩家 API', round_robin: '轮换 API' };
  let configKey;
  let submitting = false;
  let composerForm;
  let composerStateKey;
  let composerError = '';
  let visibleActions = '[]';
  let storyPreview;
  let storyBusy = false;
  let storyImporting = false;
  const canSwitchGeneration = (state) => ['LOBBY', 'PAUSED', 'FAILED'].includes(state);
  let observedPhase;
  let phaseObservedAt;
  const actionIssue = () => {
    if (!stmpClient.snapshot || !stmpClient.adapter.isRoomChatCurrent()) return '请切回联机聊天';
    if (!stmpClient.connected) return '连接中断，草稿已保留';
    if (stmpClient.syncing || storyImporting) return '正在同步，草稿已保留';
    if (stmpClient.snapshot.parked) return '房间已暂停留房，等待房主恢复';
    const { round } = stmpClient.snapshot;
    const roundIssues = { LOBBY: '等待房主开始游戏', GENERATING: '正在生成，下一轮可以发送', PAUSED: '房间已暂停', FAILED: '等待房主处理生成失败' };
    if (round.state !== 'COLLECTING') return roundIssues[round.state] ?? '本轮已锁定，草稿已保留';
    return round.eligibleMemberIds.includes(stmpClient.memberId) ? '' : '当前轮次无需你行动';
  };
  const renderComposer = () => {
    const snap = stmpClient.snapshot;
    const bar = $('composer');
    const form = snap && stmpClient.adapter.isRoomChatCurrent() ? doc.getElementById('send_form') : null;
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
    bar.hidden = !form;
    if (!form) {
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
    setText('composer-round', `第 ${round.roundId} 轮`);
    setText('composer-count', `${counts}/${round.eligibleMemberIds.length} 已准备`);
    setText('composer-hint', status);
    bar.classList.toggle('stmp-composer-error', Boolean(composerError));
    $('pass-btn').disabled = Boolean(issue) || submitting || mine === 'passed';
    $('unready-btn').disabled = Boolean(issue) || submitting || !['submitted', 'passed'].includes(mine);
  };
  const renderRoundActions = (snap) => {
    const entries = composerForm ? snap.members.flatMap(({ memberId, displayName, persona }) => {
      const action = snap.round.actions[memberId];
      if (!['submitted', 'passed'].includes(action?.status)) return [];
      return [{ memberId, displayName, avatarAssetId: persona.avatarAssetId, status: action.status,
        text: action.status === 'passed' ? '本轮跳过' : action.content }];
    }) : [];
    const serialized = JSON.stringify(entries);
    if (serialized === visibleActions) return;
    visibleActions = serialized;
    const list = $('round-actions');
    list.hidden = entries.length === 0;
    list.replaceChildren(...entries.map(({ memberId, displayName, avatarAssetId, status, text }) => {
      const row = textElement('li', 'stmp-action');
      row.dataset.tone = playerTone(memberId);
      row.dataset.action = status;
      row.append(
        playerAvatar(displayName, avatarAssetId),
        textElement('strong', 'stmp-action-author', displayName),
        textElement('span', 'stmp-action-text', text),
      );
      return row;
    }));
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
      : '已发布 · ' + (snap.config.storyConfig?.presetSummary || snap.config.storyConfig?.characterName);
    showRows($('story-diff'), storyPreview?.result.rows ?? []);
    $('story-publish').hidden = !host || snap.round.state !== 'LOBBY';
    $('story-check').hidden = !published;
    const importable = snap.round.state === 'LOBBY' || storyPreview?.result.mismatched.every((part) => part === 'preset');
    $('story-import').hidden = !storyPreview || storyPreview.result.matched || !importable || !canSwitchGeneration(snap.round.state);
    $('story-import').textContent = snap.round.state === 'LOBBY' ? '确认导入' : '应用房间预设';
    for (const id of ['story-publish', 'story-check', 'story-import']) $(id).disabled = storyBusy || !ready;
    $('story-import').disabled ||= Boolean(stmpClient.generation);
  };
  const renderGenerationSettings = (snap, member, host, ready) => {
    const { state, pauseAfterGeneration } = snap.round;
    const canSwitch = ready && canSwitchGeneration(state) && !storyBusy && !stmpClient.generation;
    const apiDisconnected = member?.api.optIn && stmpClient.adapter.getContext()?.onlineStatus === 'no_connection';
    const { presets, currentPreset, profiles } = stmpClient.adapter.readGenerationChoices();
    updateSelect($('connection-profile'), [['', profiles.length ? '选择已保存的连接' : '请先在酒馆保存连接配置'], ...profiles]);
    updateSelect($('room-preset'), [['', currentPreset ? `当前预设 · ${currentPreset}` : '请在酒馆启用聊天补全'],
      ...presets.map((name) => [name, name])]);
    $('room-preset-settings').hidden = !host;
    $('prepare-switch').hidden = !host || !['COLLECTING', 'GENERATING'].includes(state);
    $('prepare-switch').disabled = !ready || Boolean(pauseAfterGeneration);
    $('prepare-switch').textContent = state === 'GENERATING' ? '本轮生成后暂停' : '暂停并切换';
    $('switch-status').textContent = storyBusy ? '正在更新生成设置…'
      : pauseAfterGeneration ? '本轮生成结束后暂停'
      : canSwitch && apiDisconnected ? '本地模型尚未连接。重新连接后请刷新 API 状态。'
      : state === 'PAUSED' ? '已暂停，可切换 API 或预设。完成后由房主继续。'
      : state === 'FAILED' ? '可切换 API 或预设，随后重试本轮。'
      : state === 'COLLECTING' ? '房主暂停后即可切换，已提交的行动会保留。'
      : state === 'GENERATING' ? '当前生成结束后可切换。' : '';
    $('connection-profile').disabled = !canSwitch || profiles.length === 0;
    $('room-preset').disabled = !canSwitch || presets.length === 0;
    $('switch-profile').disabled = $('connection-profile').disabled || !$('connection-profile').value;
    $('switch-preset').disabled = $('room-preset').disabled || !$('room-preset').value;
    $('refresh-api').disabled = !canSwitch || !member?.api.optIn;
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
    const now = performance.now();
    const phaseKey = `${snap.roomId}/${round.roundId}/${round.state}/${round.generationId ?? ''}`;
    if (observedPhase !== phaseKey) {
      observedPhase = phaseKey;
      phaseObservedAt = now;
    }
    const elapsed = Math.floor((now - phaseObservedAt) / 1000);
    const { generationTiming, turnSyncTiming } = stmpClient;
    const applyingTurn = turnSyncTiming && turnSyncTiming.elapsedMs === undefined &&
      turnSyncTiming.generationId === round.generationId;
    const connection = !stmpClient.connected ? '重连中' : stmpClient.syncing ? '正在同步' : '已连接';
    let time = '';
    if (seconds !== null) time = `${snap.hostGraceDeadlineAt ? '房主重连' : '剩余'} ${seconds} 秒`;
    else if (connection === '已连接' && applyingTurn) time = `同步剧情已用 ${Math.floor((now - turnSyncTiming.startedAt) / 1000)} 秒`;
    else if (connection === '已连接' && round.state === 'GENERATING') time = `等待生成 ${elapsed} 秒`;
    else if (connection === '已连接' && round.state === 'COLLECTING') time = `等待提交 ${elapsed} 秒`;
    const total = round.eligibleMemberIds.length;
    $('connection').dataset.online = String(connection === '已连接');
    $('phase').dataset.phase = round.state;
    $('locked').hidden = !snap.locked;
    $('invite').hidden = !snap.inviteCode;
    $('room-progress').max = Math.max(1, total);
    $('room-progress').value = ready;
    $('room-time').hidden = !time;
    const api = [apiLabels[snap.config.apiMode], executor?.displayName, executor?.api.providerLabel, executor?.api.modelLabel];
    setText('room-title', snap.name);
    setText('connection', connection);
    setText('phase', snap.parked ? '已留房' : labels[round.state] ?? round.state);
    if ($('invite-code').textContent !== (snap.inviteCode ?? '')) {
      $('invite-copy-field').hidden = true;
      $('invite-status').hidden = true;
      setText('invite-code', snap.inviteCode ?? '');
    }
    setText('room-round', `第 ${round.roundId} 轮`);
    setText('room-ready', `${ready}/${total} 已准备`);
    setText('room-time', time);
    setText('room-api', api.filter(Boolean).join(' · '));
    setText('room-error', round.lastError ?? '');
    const timingLines = [];
    if (generationTiming) {
      timingLines.push(`第 ${generationTiming.roundId} 轮 · 本机生成`);
      for (const stage of generationTiming.stages) {
        const duration = stage.elapsedMs ?? (now - stage.startedAt);
        timingLines.push(`${stage.label} ${(duration / 1000).toFixed(2)} 秒${stage.elapsedMs === undefined ? '（进行中）' : ''}`);
      }
    }
    if (turnSyncTiming) {
      const duration = turnSyncTiming.elapsedMs ?? (now - turnSyncTiming.startedAt);
      timingLines.push(`第 ${turnSyncTiming.roundId} 轮 · 本机同步 ${(duration / 1000).toFixed(2)} 秒${turnSyncTiming.elapsedMs === undefined ? '（进行中）' : ''}`);
    }
    setText('dm-timing', timingLines.join('\n'));
  };
  const renderPlayers = (snap) => {
    const sceneName = (id) => snap.scenes.find((scene) => scene.sceneId === id)?.name ?? id;
    $('members').replaceChildren(...snap.members.map((member) => {
      const { memberId, displayName, persona, role, connected, sceneId } = member;
      const action = snap.round.actions[memberId];
      const move = snap.sceneMoveRequests?.[memberId];
      const row = textElement('li', 'stmp-player');
      row.dataset.tone = playerTone(memberId);
      const name = textElement('div', 'stmp-player-name');
      name.append(textElement('strong', 'stmp-player-label', displayName));
      if (role === 'host') name.append(textElement('span', 'stmp-tag stmp-role', '房主'));
      if (memberId === stmpClient.memberId) name.append(textElement('span', 'stmp-tag', '你'));
      const context = [persona.name !== displayName ? persona.name : '', sceneName(sceneId), move && '申请前往 ' + sceneName(move)];
      const bio = textElement('div', 'stmp-player-bio');
      bio.append(name, textElement('span', 'stmp-player-context', context.filter(Boolean).join(' · ')));
      if (persona.description) bio.append(textElement('div', 'stmp-player-detail', persona.description));
      const states = textElement('div', 'stmp-badges stmp-player-states');
      const signal = textElement('span', 'stmp-tag stmp-connection', connected ? '在线' : '离线');
      signal.dataset.online = String(connected);
      const readiness = textElement('span', 'stmp-tag stmp-readiness', actionLabels[action?.status] ?? '等待下一轮');
      readiness.dataset.action = action?.status ?? 'idle';
      states.append(signal, readiness);
      row.append(playerAvatar(displayName, persona.avatarAssetId), bio, states);
      if (action?.status === 'submitted') row.append(textElement('div', 'stmp-player-action', action.content));
      return row;
    }));
  };
  const render = (extra = {}) => {
    if (extra.error) {
      $('error').textContent = extra.error;
      if (!container.open) globalThis.toastr?.warning(extra.error, undefined, { escapeHtml: true });
    }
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
      oocOverlay.clear();
      $('invite-copy-field').hidden = true;
      $('invite-status').hidden = true;
      $('invite-address').value = '';
    }
    if (!snap || !stmpClient.adapter.isRoomChatCurrent()) oocOverlay.clear();
    else if (extra.oocMessage) oocOverlay.push(extra.oocMessage);
    $('connect-section').classList.toggle('stmp-hidden', Boolean(snap));
    $('room-section').classList.toggle('stmp-hidden', !snap);
    renderComposer();
    renderRoundActions(snap);
    stmpClient.adapter.renderSceneMessages(snap, stmpClient.memberId);
    if (!snap) {
      storyPreview = undefined;
      const saved = stmpClient.savedRoom();
      $('return-room').hidden = !saved;
      updateRoomEntryControls();
      setText('return-room', saved ? `返回上次的房间 · ${saved.roomName || '多人联机'}` : '');
      $('story-panel').dataset.bundle = '';
      $('dm').hidden = true;
      return;
    }
    const { round } = snap;
    const member = snap.members.find((item) => item.memberId === stmpClient.memberId);
    const host = member?.memberId === snap.hostMemberId;
    const ready = stmpClient.connected && !stmpClient.syncing && !storyImporting && stmpClient.adapter.isRoomChatCurrent();
    const onlineCount = snap.members.filter((item) => item.connected).length;
    $('invite-address-field').hidden = !snap.inviteCode || !['127.0.0.1', 'localhost', '[::1]'].includes(roomEndpoint(stmpClient.url).hostname);
    $('park-room').hidden = !host || snap.parked || ['GENERATING', 'LOCKED', 'COMMITTING'].includes(round.state);
    $('park-room').disabled = !ready;
    $('wake-room').hidden = !host || !snap.parked;
    $('wake-room').disabled = !ready || onlineCount < 2;
    $('step-away').hidden = !snap.parked || stmpClient.savedRoom()?.token !== stmpClient.sessionToken;
    $('step-away').disabled = stmpClient.syncing || storyImporting;
    $('leave-btn').disabled = (stmpClient.connected && stmpClient.syncing) || (host && snap.parked && !stmpClient.connected);
    setText('leave-btn', host ? '解散房间' : '退出房间');
    $('opt-in').checked = member?.api.optIn ?? false;
    $('opt-in').disabled = !ready;
    $('avatar').disabled = !ready;
    $('ooc-send').disabled = !ready;
    $('host-tools').hidden = !host;
    for (const button of $('host-tools').querySelectorAll('button')) button.disabled = !ready;
    renderGenerationSettings(snap, member, host, ready);
    renderStory(snap, member, host, ready);
    const actions = { pause: ['COLLECTING', 'GENERATING'].includes(round.state), resume: round.state === 'PAUSED', cancel: round.state === 'GENERATING', retry: round.state === 'FAILED', reopen: ['FAILED', 'PAUSED', 'GENERATING'].includes(round.state), 'force-lock': round.state === 'COLLECTING', 'force-pass': round.state === 'COLLECTING' };
    for (const [id, relevant] of Object.entries(actions)) {
      $(id).hidden = snap.parked || !relevant;
      $(id).disabled = !ready || $(id).hidden;
    }
    $('lock').textContent = snap.locked ? '解锁房间' : '锁房';
    renderPlayers(snap);
    showRows($('ooc-log'), snap.oocMessages.map((message) => `${message.authorLabel}：${message.content}`));
    const scenes = snap.scenes.map((scene) => [scene.sceneId, scene.name]);
    const historic = new Set(snap.messages.flatMap((message) => Object.keys(message.extra?.sceneOutputs ?? {})));
    const known = new Set(snap.scenes.map((scene) => scene.sceneId));
    const labelsByScene = new Map(snap.mergedScenes?.map((scene) => [scene.sceneId, scene.name]));
    updateSelect($('view-scene'), [['', '公共剧情'], ...scenes, ...[...historic].filter((id) => !known.has(id)).map((id) => [id, (labelsByScene.get(id) ?? id) + '（历史场景）'])]);
    const view = $('view-scene').value;
    $('scene-request').hidden = !snap.config.allowSceneSplit || scenes.length < 2;
    $('scene-request').disabled = !ready || !known.has(view) || member?.sceneId === view;
    showRows($('scene-history'), snap.messages.filter((message) => message.role === 'assistant')
      .map((message) => sceneHistoryBody(view ? message.extra?.sceneOutputs?.[view] : message.extra?.publicContent ?? message.content))
      .filter(Boolean));
    const memberOptions = snap.members.map((item) => [item.memberId, item.displayName]);
    updateSelect($('target-member'), [['', '选择要操作的成员'], ...memberOptions]);
    updateSelect($('assigned-member'), [['', '选择 API 执行者'], ...memberOptions]);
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
      $('assigned-member').value = snap.config.assignedExecutorId ?? '';
    }
    const inLobby = round.state === 'LOBBY' && !snap.parked;
    const issues = inLobby ? startIssues(snap, $('mvu-mode').value) : [];
    $('start-checks').hidden = !inLobby && !snap.parked;
    setText('start-checks', snap.parked
      ? onlineCount < 2 ? '房间已保留，至少两名成员返回后房主可以恢复' : '房间已保留，等待房主恢复本局'
      : issues.length ? issues.join('；') : host ? '开局条件已满足' : '开局条件已满足，等待房主开始');
    $('start').hidden = !host || !inLobby;
    $('start').disabled = !ready || issues.length > 0 || storyBusy;
    $('assigned-member-field').hidden = $('api-mode').value !== 'assigned';
    $('scene-tools').hidden = !snap.config.allowSceneSplit;
    for (const id of ['scene-move', 'scene-approve', 'scene-merge', 'source-scene-field']) $(id).hidden = scenes.length < 2;
    const target = snap.members.find((item) => item.memberId === $('target-member').value);
    const isOther = Boolean(target && target.memberId !== stmpClient.memberId);
    $('force-pass').disabled ||= !target || !round.eligibleMemberIds.includes(target.memberId) || round.actions[target.memberId]?.status !== 'pending';
    $('transfer').disabled ||= !isOther || !target?.connected || round.state === 'GENERATING';
    $('kick').disabled ||= !isOther;
    $('scene-move').disabled ||= !target;
    $('scene-approve').disabled ||= !target || !snap.sceneMoveRequests?.[target.memberId];
    setText('transfer', isOther ? `转让房主给 ${target.displayName}` : '转让房主');
    setText('kick', isOther ? `移出 ${target.displayName}` : '移出成员');
    const canSeeGenerationLog = host || round.executorMemberId === stmpClient.memberId;
    $('dm').hidden = !canSeeGenerationLog && !stmpClient.generationTiming && !stmpClient.turnSyncTiming;
    setText('dm-log', canSeeGenerationLog
      ? [round.state, round.lastError, stmpClient.lastPrompt, snap.messages.at(-1)?.content].filter(Boolean).join('\n\n') : '');
    renderCountdown();
  };

  const readInvite = () => {
    const parts = $('invite-input').value.trim().split(/\s+/);
    if (parts.length !== 3 || parts[0].toUpperCase() !== 'STMP' || !/^[a-z0-9_-]{4,64}$/i.test(parts[2])) return;
    $('ws-url').value = roomEndpoint(parts[1]).href;
    $('invite-input').value = parts[2].toUpperCase();
  };
  const enter = (create, archive) => withRoomEntry(async () => {
    const scenario = create && !archive ? currentBuiltIn() : undefined;
    if (scenario) {
      const assets = await loadBuiltInScenario(scenario.id);
      await stmpClient.adapter.installBuiltInScenario(assets, assertNoRoom);
    }
    try {
      stmpClient.adapter.assertChatAvailable();
    } catch (error) {
      if (create && !archive && !scenario) throw new Error('请先在上方选择一个内置剧本，或先打开叙事角色的普通单人聊天');
      throw error;
    }
    const name = $('display-name').value.trim() || (create ? '房主' : '玩家');
    if (!create) readInvite();
    await stmpClient.connect(roomEndpoint($('ws-url').value).href);
    const common = {
      displayName: name,
      password: $('password').value || undefined,
      persona: $('share-persona').checked ? stmpClient.adapter.readCurrentPersona() : { name, description: '' },
      api: { optIn: false },
      capabilities: stmpClient.adapter.detectCapabilities(),
    };
    const rawRoomName = $('room-name').value.trim();
    const roomName = (scenario && (!rawRoomName || rawRoomName === '联机冒险房间'))
      ? scenario.title
      : rawRoomName || '联机冒险房间';
    const options = create
      ? { ...common, roomName, archive }
      : { ...common, inviteCode: $('invite-input').value.trim() };
    if (archive) await stmpClient.importArchive(options);
    else await stmpClient.request(create ? 'room.create' : 'room.join', options, 'room.joined');
  });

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
  bind('invite-input', readInvite, 'change');
  bind('return-room', () => withRoomEntry(() => stmpClient.restore(true)));
  bind('builtin-scenario', showBuiltInSummary, 'change');
  bind('copy-invite', async () => {
    const address = $('invite-address-field').hidden ? '' : $('invite-address').value.trim();
    const url = roomEndpoint(address || stmpClient.url);
    url.search = '';
    const value = `STMP ${url.href} ${stmpClient.snapshot.inviteCode}`;
    const output = $('invite-copy-value');
    output.value = value;
    try {
      if (!globalThis.navigator?.clipboard?.writeText) throw new Error();
      await globalThis.navigator.clipboard.writeText(value);
      $('invite-copy-field').hidden = true;
      $('invite-status').hidden = false;
      setText('invite-status', '邀请已复制');
    } catch {
      $('invite-status').hidden = true;
      $('invite-copy-field').hidden = false;
      output.select();
    }
  });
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
  bind('park-room', () => send('room.park'));
  bind('wake-room', () => send('room.wake'));
  bind('step-away', async () => {
    if (stmpClient.snapshot?.parked && stmpClient.savedRoom()?.token === stmpClient.sessionToken) {
      await stmpClient.leaveLocal(undefined, { forgetSaved: false });
    }
  });
  bind('leave-btn', async () => {
    const host = stmpClient.snapshot.hostMemberId === stmpClient.memberId;
    if (host && !globalThis.confirm('确定解散房间？仍要继续跑团时，请使用「暂停留房」。')) return;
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
  const generationSwitchGuard = () => {
    const { roomId, sessionVersion } = stmpClient;
    const assertCurrent = () => {
      if (stmpClient.roomId !== roomId || stmpClient.sessionVersion !== sessionVersion || !stmpClient.connected ||
          stmpClient.syncing || stmpClient.generation || !stmpClient.adapter.isRoomChatCurrent() ||
          !canSwitchGeneration(stmpClient.snapshot?.round.state)) {
        throw new Error('请在当前联机聊天的准备室、暂停或生成失败时切换');
      }
    };
    assertCurrent();
    return assertCurrent;
  };
  const switchGeneration = (operation) => operateStory(async () => {
    const assertCurrent = generationSwitchGuard();
    storyImporting = true;
    stmpClient.adapter.changingGenerationSettings = true;
    render();
    try {
      await operation(assertCurrent);
    } finally {
      stmpClient.adapter.changingGenerationSettings = false;
      storyImporting = false;
    }
  });
  bind('prepare-switch', () => send('room.prepare_generation_switch'));
  bind('connection-profile', render, 'change');
  bind('room-preset', render, 'change');
  bind('switch-profile', () => switchGeneration(async (assertCurrent) => {
    try {
      await stmpClient.adapter.switchConnectionProfile($('connection-profile').value, assertCurrent);
    } finally {
      assertCurrent();
      await stmpClient.refreshApi(assertCurrent);
    }
  }));
  bind('refresh-api', () => switchGeneration((assertCurrent) => stmpClient.refreshApi(assertCurrent)));
  bind('switch-preset', () => switchGeneration(async (assertCurrent) => {
    const snap = stmpClient.snapshot;
    if (snap.hostMemberId !== stmpClient.memberId) throw new Error('只有房主可以发布房间预设');
    const name = $('room-preset').value;
    if (!name || !globalThis.confirm(`将应用「${name}」并向房间成员发布这套聊天补全预设。确认切换？`)) return;
    const mode = snap.round.state === 'LOBBY' ? $('mvu-mode').value : snap.config.storyConfig?.mvuMode ?? 'none';
    const storyConfig = await stmpClient.adapter.selectRoomPreset(name, async () => {
      const bundle = await stmpClient.adapter.buildStoryBundle(mode);
      bundle.storyConfig.presetSummary = name.slice(0, 120);
      assertCurrent();
      await stmpClient.publishStoryBundle(bundle);
      return bundle.storyConfig;
    });
    stmpClient.persistSession();
    await stmpClient.refreshApi(assertCurrent, storyConfig.contextHash);
    $('story-panel').open = true;
  }));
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
  bind('story-import', () => switchGeneration(async (assertSwitch) => {
    const preview = storyPreview;
    if (!preview) throw new Error('请先检查房间剧情包');
    preview.assertCurrent();
    const lobby = stmpClient.snapshot.round.state === 'LOBBY';
    const confirmation = lobby
      ? `导入房主发布的「${preview.bundle.card.name}」，并为当前联机聊天使用该角色卡和预设？随包提供的生成正则会在该角色卡上启用。`
      : `为当前联机聊天应用房主发布的预设${preview.bundle.storyConfig.presetSummary ? `「${preview.bundle.storyConfig.presetSummary}」` : ''}？`;
    if (!globalThis.confirm(confirmation)) return;
    const assertCurrent = () => {
      preview.assertCurrent();
      if (!lobby) assertSwitch();
      else if (stmpClient.snapshot.round.state !== 'LOBBY') throw new Error('房间已开局，请先重新检查剧情配置');
    };
    const result = lobby
      ? await stmpClient.adapter.installStoryBundle(preview.bundle, preview.hash, preview.roomId, assertCurrent)
      : await stmpClient.adapter.installUpdatedRoomPreset(preview.bundle, preview.hash, assertCurrent);
    if (lobby) await stmpClient.syncChat();
    assertCurrent();
    assertSwitch();
    storyPreview = { ...preview, result };
    stmpClient.persistSession();
    stmpClient.acknowledgeStoryBundle(preview.hash, result.matched);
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
  bind('target-member', render, 'change');
  bind('api-mode', render, 'change');
  bind('mvu-mode', render, 'change');
  for (const [id, type, prompt] of [['transfer', 'room.transfer_host', '确定将房主转让给'], ['kick', 'room.kick', '确定从房间移出']]) {
    bind(id, () => {
      const target = stmpClient.snapshot.members.find((member) => member.memberId === $('target-member').value);
      if (target && globalThis.confirm(`${prompt}「${target.displayName}」？`)) send(type, { memberId: target.memberId });
    });
  }
  bind('config', async () => {
    const config = stmpClient.snapshot.config;
    const mvuMode = $('mvu-mode').value;
    if (config.storyBundleHash && mvuMode !== (config.storyConfig?.mvuMode ?? 'none')) {
      throw new Error('请从剧情包发布更新后的变量模式');
    }
    send('config.update', {
      apiMode: $('api-mode').value,
      assignedExecutorId: $('api-mode').value === 'assigned' ? $('assigned-member').value || null : null,
      turnMode: $('turn-mode').value,
      allowSceneSplit: $('allow-split').checked,
      roundTimeoutSec: Number($('timeout').value),
      hostGraceSec: Number($('grace').value),
      storyConfig: config.storyBundleHash ? undefined : { ...await stmpClient.adapter.readStoryContext(), mvuMode },
    });
  });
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
  $('generation-settings').addEventListener('toggle', render);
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
  if (events?.MORE_MESSAGES_LOADED) ctx.eventSource.on(events.MORE_MESSAGES_LOADED, () => {
    stmpClient.adapter.renderSceneMessages(stmpClient.snapshot, stmpClient.memberId);
  });
  const restoreSession = () => void stmpClient.restore().then(() => render());
  if (ctx?.chatId) restoreSession();
  else if (events?.APP_READY) ctx.eventSource.once(events.APP_READY, restoreSession);
}

if (globalThis.document?.readyState === 'loading') {
  globalThis.document.addEventListener('DOMContentLoaded', mountPanel, { once: true });
} else {
  mountPanel();
}

export { stmpClient, STAdapter, runStmpProbe };
