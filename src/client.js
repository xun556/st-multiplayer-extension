import { STAdapter } from './stAdapter.js';

const PROTOCOL_VERSION = '1.0.0';
const STORAGE_KEY = 'stmp.session';
const SAVED_ROOM_KEY = 'stmp.savedRoomKey';

export class StmpClient {
  constructor(root = globalThis) {
    this.root = root;
    this.adapter = new STAdapter(root);
    this.ws = null;
    this.connected = false;
    this.syncing = false;
    this.leaving = false;
    this.roomId = null;
    this.memberId = null;
    this.sessionToken = null;
    this.snapshot = null;
    this.lastAckSeq = 0;
    this.reqSeq = 0;
    this.listeners = new Set();
    this.pending = new Map();
    this.incoming = Promise.resolve();
    this.reconnectDelay = 1000;
    this.sessionVersion = 0;
  }

  isRoomActive() {
    return Boolean(this.roomId && this.memberId);
  }

  onChange(fn) {
    this.listeners.add(fn);
  }

  notify(extra = {}) {
    for (const listener of this.listeners) listener(extra);
  }

  connect(url) {
    const ws = new this.root.WebSocket(url);
    const previous = this.ws;
    this.ws = ws;
    this.url = url;
    this.connected = false;
    previous?.close();
    return new Promise((resolve, reject) => {
      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        this.connected = true;
        this.notify();
        resolve();
      });
      ws.addEventListener('error', () => reject(new Error('无法连接房间服务，请检查 WS/WSS 地址')));
      ws.addEventListener('close', ({ code }) => {
        reject(new Error('与房间服务的连接已断开'));
        if (this.ws !== ws) return;
        this.connected = false;
        this.syncing = Boolean(this.sessionToken);
        this.cancelGeneration();
        for (const request of this.pending.values()) request.reject(new Error('房间连接已断开'));
        this.notify();
        if (code === 4001) {
          void this.leaveLocal('此房间会话已在其他页面恢复', { forgetSaved: false });
        } else {
          this.scheduleReconnect();
        }
      });
      ws.addEventListener('message', ({ data }) => {
        if (this.ws !== ws) return;
        let msg;
        try { msg = JSON.parse(data); } catch { return; }
        if (msg.protocolVersion !== PROTOCOL_VERSION) return;
        const request = this.pending.get(msg.requestId);
        if (request && msg.type === 'error') request.reject(new Error(msg.payload.message));
        if (request && msg.type === request.replyType) request.resolve(msg.payload);
        this.incoming = this.incoming.then(async () => {
          if (this.ws === ws) await this.handleServerMessage(msg);
        }).catch((error) => {
          this.syncing = this.isRoomActive();
          this.notify({ error: error.message });
        });
      });
    });
  }

  send(type, payload = {}, requestId = `req_${Date.now()}_${++this.reqSeq}`) {
    if (!this.connected || this.ws?.readyState !== this.root.WebSocket.OPEN) throw new Error('尚未连接到房间服务');
    this.ws.send(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, type, roomId: this.roomId ?? undefined, requestId, payload }));
    return requestId;
  }

  request(type, payload, replyType) {
    const requestId = `req_${Date.now()}_${++this.reqSeq}`;
    let timer;
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject, replyType });
      timer = setTimeout(() => reject(new Error('房间服务确认超时')), 8000);
      this.send(type, payload, requestId);
    }).finally(() => {
      clearTimeout(timer);
      this.pending.delete(requestId);
    });
  }

  savedRoomKey(create = false) {
    const settings = this.adapter.getContext()?.accountStorage;
    let id = settings?.getItem(SAVED_ROOM_KEY);
    if (!id && create && settings) {
      id = this.root.crypto.getRandomValues(new Uint32Array(4)).join('-');
      settings.setItem(SAVED_ROOM_KEY, id);
    }
    return id ? `stmp.savedRoom.${id}` : null;
  }

  savedRoom() {
    try {
      const key = this.savedRoomKey();
      const saved = key && JSON.parse(this.root.localStorage?.getItem(key) ?? 'null');
      return saved?.url && saved.token && saved.roomId ? saved : null;
    } catch {
      return null;
    }
  }

  persistSession({ rememberRoom = true } = {}) {
    const saved = {
      url: this.url, token: this.sessionToken, roomId: this.roomId, roomName: this.snapshot?.name,
      roomAvatar: this.adapter.roomChat?.avatar ?? this.savedRoomAvatar,
      previousChat: this.adapter.previousChat, storyPreset: this.adapter.storyPreset,
    };
    try {
      if (this.sessionToken) {
        this.root.sessionStorage?.setItem(STORAGE_KEY, JSON.stringify(saved));
      } else {
        this.root.sessionStorage?.removeItem(STORAGE_KEY);
      }
    } catch { /* Storage can be disabled in a browser. */ }
    if (rememberRoom && saved.token && saved.roomId && saved.roomAvatar) {
      try {
        const key = this.savedRoomKey(true);
        if (key) this.root.localStorage?.setItem(key, JSON.stringify(saved));
      } catch { /* Reconnect in the current tab still works without local storage. */ }
    }
  }

  async restore(fromBrowser = false) {
    if (this.leaving || this.sessionToken || (!fromBrowser && this.ws)) return;
    let saved = fromBrowser ? this.savedRoom() : null;
    if (!fromBrowser) {
      try { saved = JSON.parse(this.root.sessionStorage?.getItem(STORAGE_KEY) ?? 'null'); } catch { return; }
    }
    if (!saved?.url || !saved.token) return;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      this.connected = false;
      ws.close();
    }
    this.sessionToken = saved.token;
    this.url = saved.url;
    this.savedRoomAvatar = saved.roomAvatar;
    const currentChat = this.adapter.getContext()?.chatId;
    this.adapter.previousChat = !fromBrowser || currentChat === `STMP-${saved.roomId}` ? saved.previousChat ?? null : null;
    this.adapter.storyPreset = saved.storyPreset ?? null;
    await this.reconnect();
  }

  async reconnect() {
    if (!this.sessionToken) return;
    clearTimeout(this.reconnectTimer);
    this.syncing = true;
    this.notify();
    try {
      if (!this.connected) await this.connect(this.url);
      this.resumeRequest = this.send('room.resume', { sessionToken: this.sessionToken, lastAckSeq: this.snapshot ? this.lastAckSeq : 0 });
    } catch (error) {
      this.notify({ error: error.message });
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    if (!this.sessionToken) return;
    this.reconnectTimer = setTimeout(() => void this.reconnect(), this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 15_000);
  }

  async syncChat(reopen = false) {
    if (!this.snapshot) return;
    if (reopen) {
      await this.adapter.openRoomChat(this.roomId, this.savedRoomAvatar);
      if (this.savedRoomAvatar) await this.adapter.restoreRoomPreset();
      this.savedRoomAvatar = null;
    }
    if (!this.adapter.isRoomChatCurrent()) throw new Error('请返回联机聊天并重新同步');
    const { messages, latestVariables } = this.snapshot;
    let changed = await this.adapter.reconcileRoomChat(messages);
    for (let index = 0; index + 1 < messages.length; index += 2) {
      const userMessage = messages[index];
      const assistantMessage = messages[index + 1];
      const result = await this.adapter.applyCommittedTurn({
        userMessage,
        assistantMessage,
        variables: assistantMessage.variables ?? (latestVariables?.roundId === assistantMessage.roundId ? latestVariables : undefined),
      }, { persist: false });
      if (result.applied) changed = true;
      if (!result.applied && result.reason !== 'already_applied') throw new Error('聊天已经切换，请重新同步');
    }
    if (changed) await this.adapter.getContext()?.saveChat?.();
  }

  async roomFile(kind, path = '', options = {}, query) {
    const url = new URL(this.url);
    url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
    url.pathname = `/api/${kind}/${this.roomId}${path}`;
    url.search = query ? query.toString() : '';
    url.hash = '';
    const response = await this.root.fetch(url, {
      ...options,
      headers: { ...options.headers, Authorization: `Bearer ${this.sessionToken}` },
      cache: 'no-store',
      credentials: 'omit',
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error?.message ?? `房间文件请求失败（${response.status}）`);
    }
    return response;
  }

  async publishStoryBundle(bundle) {
    const body = JSON.stringify(bundle);
    if (new Blob([body]).size > 4 * 1024 * 1024) throw new Error('剧情包大小上限为 4 MiB');
    const response = await this.roomFile('story', '', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });
    return response.json();
  }

  storyBundleGuard() {
    const { roomId, sessionVersion } = this;
    const hash = this.snapshot?.config.storyBundleHash;
    const assertCurrent = () => {
      if (!this.connected || this.syncing || this.roomId !== roomId || this.sessionVersion !== sessionVersion ||
          !hash || this.snapshot?.config.storyBundleHash !== hash) {
        throw new Error('房间连接或剧情包已变化，请重新检查');
      }
    };
    assertCurrent();
    return { roomId, hash, assertCurrent };
  }

  async refreshApi(assertCurrent, storyHash) {
    const member = this.snapshot?.members.find((item) => item.memberId === this.memberId);
    if (!member?.api.optIn) return;
    const ctx = this.adapter.getContext();
    const connected = Boolean(ctx && ctx.onlineStatus !== 'no_connection');
    const api = this.adapter.readApiCapability(connected);
    api.optIn = true;
    if (connected) api.contextHash = storyHash ?? (await this.adapter.readStoryContext()).contextHash;
    assertCurrent();
    this.send('member.update', { api });
  }

  async readStoryBundle() {
    const guard = this.storyBundleGuard();
    const response = await this.roomFile('story');
    const bundle = await response.json();
    guard.assertCurrent();
    if (bundle.formatVersion !== 1 || await this.adapter.hash(bundle) !== guard.hash) {
      throw new Error('剧情包版本或内容校验失败');
    }
    return { ...guard, bundle };
  }

  acknowledgeStoryBundle(hash, matched) {
    const member = this.snapshot.members.find(({ memberId }) => memberId === this.memberId);
    if (!matched && member?.storyBundleHash !== hash) return;
    const patch = { storyBundleHash: matched ? hash : null };
    if (matched && member?.api.optIn) patch.api = { ...member.api, contextHash: this.snapshot.config.storyConfig.contextHash };
    this.send('member.update', patch);
  }

  async importArchive(payload) {
    const url = new URL('/api/archives/import', this.url);
    url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
    const response = await this.root.fetch(url, {
      method: 'POST', body: JSON.stringify(payload), credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.message ?? `导入请求失败（${response.status}）`);
    }
    this.sessionToken = (await response.json()).sessionToken;
    await this.reconnect();
  }

  async loadHistory(through) {
    let after = 0;
    const messages = [];
    while (after < through) {
      const query = new URLSearchParams({ after: String(after), through: String(through) });
      const response = await this.roomFile('history', '', {}, query);
      const page = (await response.json()).messages;
      const next = page.at(-1)?.seq;
      if (!next || next <= after || next > through) throw new Error('联机历史分页未能完整同步');
      messages.push(...page);
      after = next;
    }
    return messages;
  }

  requestSnapshot() {
    if (!this.isRoomActive() || !this.connected) return;
    this.syncing = true;
    this.send('sync.request', { afterSeq: 0 });
    this.notify();
  }

  async handleServerMessage(msg) {
    const { type, payload, seq } = msg;
    if (type === 'error') {
      if (this.resumeRequest === msg.requestId && ['UNAUTHORIZED', 'INVALID_STATE'].includes(payload.code)) {
        await this.leaveLocal(payload.message);
      } else {
        this.notify({ error: `[${payload.code}] ${payload.message}` });
      }
      return;
    }
    if (type === 'room.joined' || type === 'room.snapshot') {
      this.roomId = msg.roomId;
      this.memberId = payload.memberId;
      this.sessionToken = payload.sessionToken ?? this.sessionToken;
      this.snapshot = payload.snapshot;
      this.persistSession({ rememberRoom: false });
      this.syncing = true;
      this.notify();
      if (payload.historyThroughSeq) this.snapshot.messages = await this.loadHistory(payload.historyThroughSeq);
      const restoredRoomAvatar = this.savedRoomAvatar;
      await this.syncChat(true);
      this.persistSession();
      this.lastAckSeq = this.snapshot.seq;
      this.reconnectDelay = 1000;
      if (restoredRoomAvatar) {
        const { sessionVersion } = this;
        try {
          await this.refreshApi(() => {
            if (this.sessionVersion !== sessionVersion) throw new Error('房间连接已变化');
          });
        } catch (error) {
          if (this.sessionVersion === sessionVersion) this.notify({ error: error.message });
        }
      }
      this.syncing = false;
      this.notify();
      return;
    }
    if (!this.snapshot || msg.roomId !== this.roomId) return;
    if (type === 'sync.events') {
      for (const event of payload.events) {
        if (event.seq !== this.lastAckSeq + 1) return this.requestSnapshot();
        await this.applyEvent(event);
        if (!this.snapshot) return;
        this.lastAckSeq = event.seq;
      }
      if (this.lastAckSeq !== seq) return this.requestSnapshot();
      this.syncing = false;
      this.reconnectDelay = 1000;
    } else if (type === 'generation.assigned') {
      if (!this.syncing && this.snapshot.round.generationId === payload.generationId && payload.executorMemberId === this.memberId) {
        void this.executeAssignedGeneration(payload);
      }
      return;
    } else if (type === 'room.invite_rotated') {
      this.snapshot.inviteCode = payload.inviteCode;
    } else if (type === 'room.archive') {
      this.notify({ archive: payload });
    } else if (seq > this.lastAckSeq && !this.syncing) {
      if (seq !== this.lastAckSeq + 1) return this.requestSnapshot();
      await this.applyEvent(msg);
      this.lastAckSeq = seq;
      if (type === 'ooc.message') return this.notify({ oocMessage: payload.message });
    }
    this.notify();
  }

  async applyEvent({ type, payload }) {
    const snapshot = this.snapshot;
    if (payload.round) snapshot.round = payload.round;
    if (payload.config) snapshot.config = payload.config;
    if (payload.scenes) snapshot.scenes = payload.scenes;
    if (payload.mergedScenes) snapshot.mergedScenes = payload.mergedScenes;
    if (payload.sceneMoveRequests) snapshot.sceneMoveRequests = payload.sceneMoveRequests;
    if (payload.members) snapshot.members = payload.members;
    if (payload.member) {
      const index = snapshot.members.findIndex((member) => member.memberId === payload.member.memberId);
      if (index < 0) snapshot.members.push(payload.member);
      else snapshot.members[index] = payload.member;
    }
    if (type === 'member.changed' && ['kicked', 'left'].includes(payload.action)) {
      if (payload.memberId === this.memberId) return this.leaveLocal(payload.action === 'kicked' ? '您已被房主移出房间' : undefined);
      snapshot.members = snapshot.members.filter((member) => member.memberId !== payload.memberId);
    }
    if (type === 'member.changed' && payload.hostMemberId) {
      snapshot.hostMemberId = payload.hostMemberId;
      snapshot.inviteCode = undefined;
      if (this.memberId === snapshot.hostMemberId) this.requestSnapshot();
    }
    if (type === 'room.locked') snapshot.locked = payload.locked;
    if (type === 'room.parked') snapshot.parked = payload.parked;
    if (type === 'host.disconnect_warning') snapshot.hostGraceDeadlineAt = payload.graceDeadlineAt;
    if (type === 'ooc.message') snapshot.oocMessages = [...snapshot.oocMessages, payload.message].slice(-200);
    if (type === 'turn.committed') {
      if (!this.adapter.isRoomChatCurrent()) throw new Error('请返回联机聊天并重新同步');
      const timing = {
        roundId: payload.committedRoundId,
        generationId: payload.generationId,
        startedAt: performance.now(),
      };
      this.turnSyncTiming = timing;
      try {
        await this.adapter.applyCommittedTurn(payload);
      } finally {
        timing.elapsedMs = performance.now() - timing.startedAt;
      }
      snapshot.messages.push(payload.userMessage, { ...payload.assistantMessage, variables: payload.variables ?? undefined });
      snapshot.latestVariables = payload.variables;
      snapshot.round = payload.nextRound;
    }
    if (type !== 'turn.committed' && this.generation && this.generation !== snapshot.round.generationId) this.cancelGeneration();
    if (snapshot.round.state === 'CLOSED') await this.leaveLocal(payload.reason ?? snapshot.round.lastError);
  }

  async executeAssignedGeneration(task) {
    if (this.generation) {
      if (this.generation !== task.generationId) this.queuedGeneration = task;
      return;
    }
    const { roundId, revision, generationId, leaseToken, fencingToken } = task;
    const lease = { roundId, generationId, leaseToken };
    const version = this.sessionVersion;
    const stillCurrent = () => this.sessionVersion === version && this.connected && this.snapshot?.round.generationId === generationId;
    const timing = { roundId, stages: [] };
    this.generationTiming = timing;
    const finishStage = (now) => {
      const stage = timing.stages.at(-1);
      if (stage) stage.elapsedMs = now - stage.startedAt;
    };
    const onStage = (label) => {
      const now = performance.now();
      finishStage(now);
      timing.stages.push({ label, startedAt: now });
    };
    this.generationAbort = new AbortController();
    this.generation = generationId;
    let heartbeat;
    try {
      onStage('领取生成任务');
      await this.request('generation.claim', lease, 'generation.claimed');
      if (!stillCurrent() || this.syncing) throw new Error('生成租约已失效');
      const me = this.snapshot.members.find((member) => member.memberId === this.memberId);
      if (!me?.api.optIn) throw new Error('您已撤销本地 API 授权');
      heartbeat = setInterval(() => {
        if (stillCurrent()) {
          try { this.send('generation.heartbeat', lease); } catch { this.cancelGeneration(); }
        }
      }, 20_000);
      this.lastPrompt = task.combinedUserPrompt;
      const result = await this.adapter.runAuthorizedGeneration({ ...task, signal: this.generationAbort.signal, onStage });
      if (!stillCurrent()) return;
      onStage('提交生成结果');
      await this.request('generation.result', { ...lease, revision, fencingToken, ...result }, 'generation.accepted');
    } catch (error) {
      if (stillCurrent()) this.send('generation.fail', { ...lease, reason: String(error.message || '本地生成失败').slice(0, 500) });
    } finally {
      finishStage(performance.now());
      clearInterval(heartbeat);
      this.generation = null;
      this.generationAbort = null;
      const queued = this.queuedGeneration;
      this.queuedGeneration = null;
      if (queued && this.connected && !this.syncing && this.snapshot?.round.generationId === queued.generationId) {
        void this.executeAssignedGeneration(queued);
      }
      this.notify();
    }
  }

  cancelGeneration() {
    this.generationAbort?.abort();
    this.adapter.cancelGeneration();
  }

  async leaveLocal(reason, { forgetSaved = true } = {}) {
    if (this.leaving) return;
    this.leaving = true;
    this.sessionVersion += 1;
    this.cancelGeneration();
    clearTimeout(this.reconnectTimer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    for (const request of this.pending.values()) request.reject(new Error('已经离开联机房间'));
    if (forgetSaved && this.sessionToken && this.savedRoom()?.token === this.sessionToken) {
      try { this.root.localStorage?.removeItem(this.savedRoomKey()); } catch { /* Local storage can be unavailable. */ }
    }
    this.connected = false;
    this.syncing = false;
    this.roomId = null;
    this.memberId = null;
    this.sessionToken = null;
    this.savedRoomAvatar = null;
    this.snapshot = null;
    this.lastAckSeq = 0;
    this.lastPrompt = null;
    this.generationTiming = null;
    this.turnSyncTiming = null;
    this.queuedGeneration = null;
    this.persistSession();
    this.notify({ error: reason });
    try {
      await this.adapter.closeRoomChat();
    } finally {
      this.leaving = false;
      this.notify();
    }
  }
}
