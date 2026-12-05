import crypto from 'node:crypto';
import {
  type ApiMode,
  type ApiCapability,
  type ChatMessageRecord,
  type ClientCapabilities,
  type ConfigRevision,
  type ErrorCode,
  MAX_ROOM_MEMBERS,
  type Member,
  type OocMessageRecord,
  type Persona,
  PROTOCOL_VERSION,
  type RoomSnapshot,
  type RoundSnapshot,
  type Scene,
  type ServerEnvelope,
  type SubmittedAction,
  type TurnMode,
  type VariableSnapshot,
  formatCombinedPlayerActions,
  parseStructuredGenerationOutput,
} from '@st-mp/protocol';
import { RoomStorage } from './storage.js';

export class RoomError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface GenerationLease {
  generationId: string;
  roundId: number;
  revision: number;
  fencingToken: number;
  leaseToken: string;
  executorMemberId: string;
  expiresAt: number;
  deadlineAt: number;
  combinedText: string;
  entries: Array<SubmittedAction & { displayName: string; characterName: string; sceneName?: string; passed: boolean }>;
  sceneIds: string[];
  memberScenes: Record<string, string>;
}

interface RoomUpdate {
  events: ServerEnvelope[];
  assignedEvent?: { targetMemberId: string; envelope: ServerEnvelope };
}

export interface RoomInternalState {
  roomId: string;
  name: string;
  inviteCode: string;
  passwordHash: string | null;
  locked: boolean;
  parked: boolean;
  hostMemberId: string;
  hostDisconnectedAt: number | null;
  hostGraceDeadlineAt: number | null;
  seq: number;
  members: Map<string, Member>;
  scenes: Map<string, Scene>;
  mergedScenes: Array<Scene & { mergedInto: string }>;
  sceneMoveRequests: Record<string, string>;
  round: RoundSnapshot;
  config: ConfigRevision;
  messages: ChatMessageRecord[];
  oocMessages: OocMessageRecord[];
  latestVariables: VariableSnapshot | null;
  activeLease: GenerationLease | null;
  fencingCounter: number;
  roundRobinIndex: number;
}

const LEASE_TTL_MS = 90_000;
const GENERATION_TIMEOUT_MS = 10 * 60_000;
const MAX_OOC_MESSAGES = 200;
const PARKED_SESSION_MS = 30 * 24 * 3600 * 1000;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, expected] = stored.split(':');
  if (!salt || !expected) return false;
  const actual = crypto.scryptSync(password, salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}

export function generateInviteCode(): string {
  return crypto.randomBytes(6).toString('base64url').toUpperCase();
}

export class RoomManager {
  private rooms = new Map<string, RoomInternalState>();
  private inviteIndex = new Map<string, string>();

  constructor(private readonly storage: RoomStorage) {
    this.restoreFromStorage();
  }

  private restoreFromStorage(): void {
    const rows = this.storage.loadAllRooms();
    for (const row of rows) {
      const parsed = JSON.parse(row.state_json) as {
        members: Member[];
        scenes: Scene[];
        mergedScenes?: RoomInternalState['mergedScenes'];
        sceneMoveRequests?: Record<string, string>;
        round: RoundSnapshot;
        config: ConfigRevision;
        messages: ChatMessageRecord[];
        oocMessages?: OocMessageRecord[];
        latestVariables: VariableSnapshot | null;
        fencingCounter: number;
        roundRobinIndex: number;
        hostDisconnectedAt?: number | null;
        hostGraceDeadlineAt?: number | null;
        parked?: boolean;
      };

      // Server restart invalidates any in-flight generation lease and marks members offline
      const members = new Map<string, Member>();
      for (const m of parsed.members) {
        members.set(m.memberId, { ...m, connected: false });
      }
      const scenes = new Map<string, Scene>();
      for (const s of parsed.scenes) {
        scenes.set(s.sceneId, s);
      }

      const round: RoundSnapshot = { ...parsed.round };
      const lastMessage = parsed.messages.at(-1);
      if (parsed.latestVariables && !/^[a-f0-9]{64}$/.test(parsed.latestVariables.hash)) {
        parsed.latestVariables.hash = crypto.createHash('sha256').update(JSON.stringify(parsed.latestVariables.data)).digest('hex');
        if (lastMessage) parsed.latestVariables.roundId = lastMessage.roundId;
      }
      const wasCollecting = round.state === 'COLLECTING';
      if (round.state === 'LOCKED' || round.state === 'GENERATING' || round.state === 'COMMITTING') {
        delete round.pauseAfterGeneration;
        round.state = 'FAILED';
        round.revision += 1;
        round.generationId = null;
        round.executorMemberId = null;
        round.lastError = '服务端已重启，旧生成租约已回收，请重试或退回收集。';
      } else if (wasCollecting) {
        round.state = 'PAUSED';
        round.revision += 1;
        round.deadlineAt = null;
        round.lastError = '房主离线，房间已自动暂停';
      }

      const room: RoomInternalState = {
        roomId: row.room_id,
        name: row.name,
        inviteCode: row.invite_code,
        passwordHash: row.password_hash,
        locked: row.locked === 1,
        parked: parsed.parked ?? false,
        hostMemberId: row.host_member_id,
        hostDisconnectedAt: parsed.hostDisconnectedAt ?? (wasCollecting ? Date.now() : null),
        hostGraceDeadlineAt: parsed.hostGraceDeadlineAt ?? null,
        seq: row.seq,
        members,
        scenes,
        mergedScenes: parsed.mergedScenes ?? [],
        sceneMoveRequests: parsed.sceneMoveRequests ?? {},
        round,
        config: {
          ...parsed.config,
          turnMode: parsed.config?.turnMode ?? 'all',
          roundTimeoutSec: parsed.config?.roundTimeoutSec ?? 0,
          hostGraceSec: parsed.config?.hostGraceSec ?? 120,
          allowSceneSplit: parsed.config?.allowSceneSplit ?? true,
        },
        messages: parsed.messages,
        oocMessages: Array.isArray(parsed.oocMessages) ? parsed.oocMessages : [],
        latestVariables: parsed.latestVariables,
        activeLease: null,
        fencingCounter: parsed.fencingCounter ?? 0,
        roundRobinIndex: parsed.roundRobinIndex ?? 0,
      };
      this.rooms.set(room.roomId, room);
      this.inviteIndex.set(room.inviteCode, room.roomId);
      if (room.round.state !== 'CLOSED') this.emitEvent(room, 'room.recovered', {});
    }
  }

  private persist(room: RoomInternalState): void {
    const stateJson = JSON.stringify({
      members: Array.from(room.members.values()),
      scenes: Array.from(room.scenes.values()),
      mergedScenes: room.mergedScenes,
      sceneMoveRequests: room.sceneMoveRequests,
      round: room.round,
      config: room.config,
      messages: room.messages,
      oocMessages: room.oocMessages,
      latestVariables: room.latestVariables,
      fencingCounter: room.fencingCounter,
      roundRobinIndex: room.roundRobinIndex,
      hostDisconnectedAt: room.hostDisconnectedAt,
      hostGraceDeadlineAt: room.hostGraceDeadlineAt,
      parked: room.parked,
    });
    this.storage.saveRoomSnapshot({
      room_id: room.roomId,
      name: room.name,
      invite_code: room.inviteCode,
      password_hash: room.passwordHash,
      locked: room.locked ? 1 : 0,
      host_member_id: room.hostMemberId,
      seq: room.seq,
      state_json: stateJson,
      updated_at: Date.now(),
    });
  }

  private emitEvent<T>(room: RoomInternalState, type: string, payload: T, requestId?: string, write?: () => void): ServerEnvelope<T> {
    const seq = room.seq + 1;
    const eventId = crypto.randomUUID();
    const frozenPayload = structuredClone(payload);
    room.seq = seq;
    try {
      this.storage.transaction(() => {
        write?.();
        this.storage.appendEvent(room.roomId, seq, eventId, type, room.round.revision, frozenPayload);
        this.persist(room);
      });
    } catch (error) {
      room.seq -= 1;
      throw error;
    }
    return {
      protocolVersion: PROTOCOL_VERSION,
      type,
      roomId: room.roomId,
      requestId,
      seq: room.seq,
      revision: room.round.revision,
      eventId,
      payload: frozenPayload,
    };
  }

  toSnapshot(room: RoomInternalState, includeInviteCode = false): RoomSnapshot {
    return {
      roomId: room.roomId,
      name: room.name,
      locked: room.locked,
      parked: room.parked,
      inviteCode: includeInviteCode ? room.inviteCode : undefined,
      hostMemberId: room.hostMemberId,
      hostDisconnectedAt: room.hostDisconnectedAt,
      hostGraceDeadlineAt: room.hostGraceDeadlineAt,
      seq: room.seq,
      members: Array.from(room.members.values()),
      scenes: Array.from(room.scenes.values()),
      mergedScenes: room.mergedScenes,
      sceneMoveRequests: room.sceneMoveRequests,
      round: room.round,
      config: room.config,
      messages: room.messages,
      oocMessages: room.oocMessages,
      latestVariables: room.latestVariables,
    };
  }

  getRoom(roomId: string): RoomInternalState {
    const room = this.rooms.get(roomId);
    if (!room) throw new RoomError('ROOM_NOT_FOUND', '房间不存在');
    return room;
  }

  createRoom(input: {
    roomName: string;
    displayName: string;
    persona: Persona;
    password?: string;
    api?: ApiCapability;
    capabilities?: ClientCapabilities;
  }, archive?: RoomSnapshot): { room: RoomInternalState; member: Member; sessionToken: string; snapshot: RoomSnapshot } {
    const roomId = `room_${crypto.randomBytes(6).toString('hex')}`;
    const memberId = `mem_${crypto.randomBytes(6).toString('hex')}`;
    const inviteCode = generateInviteCode();
    const defaultSceneId = archive?.scenes[0]?.sceneId ?? 'scene_main';
    const now = Date.now();

    const host: Member = {
      memberId,
      displayName: input.displayName,
      role: 'host',
      connected: true,
      sceneId: defaultSceneId,
      persona: input.persona,
      api: {
        optIn: input.api?.optIn ?? false,
        contextHash: input.api?.contextHash,
        providerLabel: input.api?.providerLabel,
        modelLabel: input.api?.modelLabel,
      },
      capabilities: input.capabilities,
      joinedAt: now,
    };

    const mainScene: Scene = {
      sceneId: defaultSceneId,
      name: '主场景',
      description: '默认共享场景',
      createdAt: now,
    };

    const room: RoomInternalState = {
      roomId,
      name: input.roomName,
      inviteCode,
      passwordHash: input.password ? hashPassword(input.password) : null,
      locked: false,
      parked: false,
      hostMemberId: memberId,
      hostDisconnectedAt: null,
      hostGraceDeadlineAt: null,
      seq: 0,
      members: new Map([[memberId, host]]),
      scenes: new Map(archive?.scenes.map((scene) => [scene.sceneId, scene]) ?? [[defaultSceneId, mainScene]]),
      mergedScenes: archive?.mergedScenes ?? [],
      sceneMoveRequests: {},
      round: {
        roundId: (archive?.messages.at(-1)?.roundId ?? 0) + 1,
        state: 'LOBBY',
        revision: 1,
        eligibleMemberIds: [memberId],
        actions: {
          [memberId]: {
            memberId,
            sceneId: defaultSceneId,
            status: 'pending',
            content: '',
            updatedAt: now,
          },
        },
        generationId: null,
        executorMemberId: null,
        deadlineAt: null,
        expectedNextMemberIds: [],
        lastError: null,
      },
      config: {
        configRevision: 1,
        apiMode: 'host',
        assignedExecutorId: null,
        turnOrder: [memberId],
        turnMode: archive?.config.turnMode ?? 'all',
        roundTimeoutSec: archive?.config.roundTimeoutSec ?? 0,
        hostGraceSec: archive?.config.hostGraceSec ?? 120,
        allowSceneSplit: archive?.config.allowSceneSplit ?? true,
      },
      messages: archive?.messages ?? [],
      oocMessages: [],
      latestVariables: archive?.latestVariables ?? null,
      activeLease: null,
      fencingCounter: 0,
      roundRobinIndex: 0,
    };

    const sessionToken = crypto.randomBytes(24).toString('base64url');
    this.storage.transaction(() => {
      this.persist(room);
      this.storage.saveSession(sessionToken, roomId, memberId, now + 7 * 24 * 3600 * 1000);
    });
    this.rooms.set(roomId, room);
    this.inviteIndex.set(inviteCode, roomId);

    return {
      room,
      member: host,
      sessionToken,
      snapshot: this.toSnapshot(room, true),
    };
  }

  joinRoom(input: {
    inviteCode: string;
    password?: string;
    displayName: string;
    persona: Persona;
    api?: ApiCapability;
    capabilities?: ClientCapabilities;
  }): { room: RoomInternalState; member: Member; sessionToken: string; event: ServerEnvelope } {
    const roomId = this.inviteIndex.get(input.inviteCode.trim().toUpperCase());
    if (!roomId) throw new RoomError('ROOM_NOT_FOUND', '邀请码无效或房间不存在');
    const room = this.getRoom(roomId);

    if (room.round.state === 'CLOSED') {
      throw new RoomError('INVALID_STATE', '房间已关闭');
    }
    if (room.locked) {
      throw new RoomError('ROOM_LOCKED', '房间已锁定，禁止新成员加入');
    }
    if (room.members.size >= MAX_ROOM_MEMBERS) {
      throw new RoomError('ROOM_FULL', `房间人数已达上限 (${MAX_ROOM_MEMBERS})`);
    }
    if (room.passwordHash) {
      if (!input.password || !verifyPassword(input.password, room.passwordHash)) {
        throw new RoomError('INVALID_PASSWORD', '房间密码错误');
      }
    }
    const variableMode = room.latestVariables?.mvuMode ?? room.config.storyConfig?.mvuMode;
    if (variableMode && variableMode !== 'none' && (!input.capabilities?.mvuMode || input.capabilities.mvuMode === 'none')) {
      throw new RoomError('INVALID_STATE', '该房间已启用 MVU，请在本地加载对应框架后再加入');
    }

    const memberId = `mem_${crypto.randomBytes(6).toString('hex')}`;
    const defaultSceneId = room.scenes.keys().next().value ?? 'scene_main';
    const now = Date.now();

    const member: Member = {
      memberId,
      displayName: input.displayName,
      role: 'player',
      connected: true,
      sceneId: defaultSceneId,
      persona: input.persona,
      api: {
        optIn: input.api?.optIn ?? false,
        contextHash: input.api?.contextHash,
        providerLabel: input.api?.providerLabel,
        modelLabel: input.api?.modelLabel,
      },
      capabilities: input.capabilities,
      joinedAt: now,
    };

    room.members.set(memberId, member);
    room.config.turnOrder.push(memberId);
    // New member takes effect in the NEXT round (not added to current frozen eligibleMemberIds unless in LOBBY)
    const joinsCurrentRound = room.round.state === 'LOBBY' || (room.round.state === 'COLLECTING' && room.members.size === 2 && room.round.eligibleMemberIds.length < 2);
    if (joinsCurrentRound) {
      room.round.eligibleMemberIds.push(memberId);
      room.round.actions[memberId] = {
        memberId,
        sceneId: defaultSceneId,
        status: 'pending',
        content: '',
        updatedAt: now,
      };
      if (room.round.state === 'COLLECTING') this.refreshRoundDeadline(room);
    }

    const sessionToken = crypto.randomBytes(24).toString('base64url');
    this.storage.saveSession(sessionToken, roomId, memberId, now + 7 * 24 * 3600 * 1000);

    const event = this.emitEvent(room, 'member.changed', {
      action: 'joined',
      member,
      nextRoundEffective: !joinsCurrentRound,
      round: room.round,
    });

    return { room, member, sessionToken, event };
  }

  resumeSession(sessionToken: string, lastAckSeq: number): {
    room: RoomInternalState;
    member: Member;
    events: Array<{ seq: number; eventId: string; type: string; revision: number; payload: unknown }>;
    needsSnapshot: boolean;
    reconnectEvent: ServerEnvelope;
    extraEvents: ServerEnvelope[];
  } {
    const sess = this.storage.getSession(sessionToken);
    if (!sess) throw new RoomError('UNAUTHORIZED', '会话令牌无效或已过期');
    const room = this.getRoom(sess.roomId);
    if (room.round.state === 'CLOSED') throw new RoomError('INVALID_STATE', '房间已关闭');
    const member = room.members.get(sess.memberId);
    if (!member) throw new RoomError('UNAUTHORIZED', '成员已不在房间中');

    member.connected = true;
    const { events, needsSnapshot } = this.getSyncEvents(room, lastAckSeq);
    const extraEvents: ServerEnvelope[] = [];
    if (member.memberId === room.hostMemberId && room.hostDisconnectedAt !== null) {
      room.hostDisconnectedAt = null;
      room.hostGraceDeadlineAt = null;
      if (room.round.state === 'PAUSED' && room.round.lastError === '房主离线，房间已自动暂停') {
        room.round.state = 'COLLECTING';
        room.round.revision += 1;
        room.round.lastError = null;
        this.refreshRoundDeadline(room);
        extraEvents.push(
          this.emitEvent(room, 'round.changed', {
            round: room.round,
            reason: '房主已重连，房间自动恢复',
          }),
        );
      }
      extraEvents.push(
        this.emitEvent(room, 'host.disconnect_warning', {
          active: false,
          hostMemberId: room.hostMemberId,
          graceDeadlineAt: null,
        }),
      );
    }
    const reconnectEvent = this.emitEvent(room, 'member.changed', {
      action: 'reconnected',
      member,
    });

    return { room, member, events, needsSnapshot, reconnectEvent, extraEvents };
  }

  getSyncEvents(room: RoomInternalState, afterSeq: number) {
    const events = this.storage.getEventsAfter(room.roomId, afterSeq, 500).map((event) => {
      // Legacy databases may contain private assignments. Reuse their sequence only.
      return event.type === 'generation.assigned'
        ? { ...event, type: 'generation.status', payload: {} }
        : event;
    });
    const needsSnapshot = afterSeq === 0 || afterSeq > room.seq || events.length >= 500 ||
      events.length !== room.seq - afterSeq || events.some((event, index) => event.seq !== afterSeq + index + 1) ||
      events.some((event) => event.type === 'room.recovered') || Buffer.byteLength(JSON.stringify(events)) > 768 * 1024;
    return { events, needsSnapshot };
  }

  markDisconnected(roomId: string, memberId: string): ServerEnvelope[] {
    const room = this.rooms.get(roomId);
    if (!room) return [];
    const member = room.members.get(memberId);
    if (!member?.connected) return [];
    member.connected = false;
    const events: ServerEnvelope[] = [];
    events.push(this.emitEvent(room, 'member.changed', { action: 'disconnected', member }));

    // If host disconnects, pause room automatically and start host grace countdown
    if (memberId === room.hostMemberId && room.round.state !== 'CLOSED' && !room.parked) {
      const now = Date.now();
      const graceSec = room.config.hostGraceSec ?? 120;
      room.hostDisconnectedAt = now;
      room.hostGraceDeadlineAt = now + graceSec * 1000;
      if (room.round.state === 'COLLECTING') {
        room.round.state = 'PAUSED';
        room.round.revision += 1;
        room.round.deadlineAt = null;
        room.round.lastError = '房主离线，房间已自动暂停';
        events.push(
          this.emitEvent(room, 'round.changed', {
            round: room.round,
            reason: '房主离线，房间已自动暂停',
          }),
        );
      }
      events.push(
        this.emitEvent(room, 'host.disconnect_warning', {
          active: true,
          hostMemberId: room.hostMemberId,
          hostName: member.displayName,
          graceSec,
          graceDeadlineAt: room.hostGraceDeadlineAt,
        }),
      );
    }

    // If current generation executor disconnects, fail generation cleanly so host can retry/reassign
    if (
      room.round.state === 'GENERATING' &&
      room.activeLease &&
      (room.activeLease.executorMemberId === memberId || memberId === room.hostMemberId)
    ) {
      delete room.round.pauseAfterGeneration;
      room.round.state = 'FAILED';
      room.round.revision += 1;
      room.round.generationId = null;
      room.round.executorMemberId = null;
      room.round.lastError = '房主或执行者断线，生成已中止，请重试或切换执行者。';
      room.activeLease = null;
      events.push(this.emitEvent(room, 'round.changed', { round: room.round }));
    }

    return events;
  }

  startRoom(roomId: string, hostId: string): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    this.assertRoomUnparked(room);
    if (room.round.state !== 'LOBBY' || [...room.members.values()].filter((member) => member.connected).length < 2) {
      throw new RoomError('INVALID_STATE', '准备室至少需要两名在线成员才能开始');
    }
    const bundleHash = room.config.storyBundleHash;
    const awaitingBundle = bundleHash && [...room.members.values()].filter((member) =>
      member.memberId !== hostId && member.connected && member.storyBundleHash !== bundleHash);
    if (awaitingBundle && awaitingBundle.length > 0) {
      throw new RoomError('INVALID_STATE', `等待玩家校验剧情包：${awaitingBundle.map((member) => member.displayName).join('、')}`);
    }
    const variableMode = room.config.storyConfig?.mvuMode;
    if (variableMode && variableMode !== 'none' && [...room.members.values()].some((member) =>
      !member.capabilities?.mvuMode || member.capabilities.mvuMode === 'none')) {
      throw new RoomError('INVALID_STATE', '所有成员均需先载入房间所选的 MVU 框架');
    }
    this.selectExecutor(room, false);
    room.round.state = 'COLLECTING';
    room.round.revision += 1;
    this.refreshRoundDeadline(room);
    return this.emitEvent(room, 'round.changed', { round: room.round });
  }

  closeRoom(roomId: string, hostId: string, reason = '房主已解散房间'): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    room.activeLease = null;
    delete room.round.pauseAfterGeneration;
    room.round.state = 'CLOSED';
    room.round.revision += 1;
    room.round.deadlineAt = null;
    room.round.lastError = reason;
    room.hostGraceDeadlineAt = null;
    const event = this.emitEvent(room, 'round.changed', { round: room.round, reason });
    this.storage.revokeSessions(roomId);
    return event;
  }

  lockRoom(roomId: string, hostId: string, locked: boolean): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    room.locked = locked;
    return this.emitEvent(room, 'room.locked', { locked });
  }

  exportRoom(roomId: string, hostId: string) {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    const snapshot = this.toSnapshot(room);
    return { formatVersion: 1, exportedAt: Date.now(), snapshot: {
      ...snapshot, config: { ...snapshot.config, storyBundleHash: undefined },
    } };
  }

  purgeClosedRooms(before: number): void {
    for (const roomId of this.storage.deleteClosedRooms(before)) {
      const room = this.rooms.get(roomId);
      if (room) this.inviteIndex.delete(room.inviteCode);
      this.rooms.delete(roomId);
    }
  }

  submitAction(
    roomId: string,
    memberId: string,
    roundId: number,
    revision: number,
    content: string,
  ): { events: ServerEnvelope[]; assignedEvent?: { targetMemberId: string; envelope: ServerEnvelope } } {
    const room = this.getRoom(roomId);
    this.assertRoundWritable(room, memberId, roundId, revision);

    const member = room.members.get(memberId)!;
    room.round.actions[memberId] = {
      memberId,
      sceneId: member.sceneId,
      status: 'submitted',
      content,
      updatedAt: Date.now(),
    };

    const events: ServerEnvelope[] = [
      this.emitEvent(room, 'round.changed', { round: room.round }),
    ];

    const assignedEvent = this.tryLockAndAssignGeneration(room, events);
    return { events, assignedEvent };
  }

  passTurn(
    roomId: string,
    memberId: string,
    roundId: number,
    revision: number,
  ): { events: ServerEnvelope[]; assignedEvent?: { targetMemberId: string; envelope: ServerEnvelope } } {
    const room = this.getRoom(roomId);
    this.assertRoundWritable(room, memberId, roundId, revision);

    const member = room.members.get(memberId)!;
    room.round.actions[memberId] = {
      memberId,
      sceneId: member.sceneId,
      status: 'passed',
      content: '',
      updatedAt: Date.now(),
    };

    const events: ServerEnvelope[] = [
      this.emitEvent(room, 'round.changed', { round: room.round }),
    ];
    const assignedEvent = this.tryLockAndAssignGeneration(room, events);
    return { events, assignedEvent };
  }

  forcePassMember(
    roomId: string,
    hostId: string,
    roundId: number,
    revision: number,
    targetMemberId: string,
  ): { events: ServerEnvelope[]; assignedEvent?: { targetMemberId: string; envelope: ServerEnvelope } } {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    if (room.round.state !== 'COLLECTING') {
      throw new RoomError('INVALID_STATE', `当前回合状态 (${room.round.state}) 不允许强制跳过`);
    }
    if (room.round.roundId !== roundId || room.round.revision !== revision) {
      throw new RoomError('STALE_REVISION', '回合版本已过期，请刷新后重试');
    }
    if (!room.round.eligibleMemberIds.includes(targetMemberId)) {
      throw new RoomError('NOT_ELIGIBLE', '目标成员不在本轮行动名单中');
    }
    if (room.round.actions[targetMemberId]?.status !== 'pending') {
      throw new RoomError('INVALID_STATE', '只能强制跳过尚未准备的成员');
    }
    const target = room.members.get(targetMemberId);
    room.round.actions[targetMemberId] = {
      memberId: targetMemberId,
      sceneId: target?.sceneId ?? 'scene_main',
      status: 'passed',
      content: '',
      updatedAt: Date.now(),
    };
    const events: ServerEnvelope[] = [
      this.emitEvent(room, 'round.changed', {
        round: room.round,
        reason: `房主已跳过 ${target?.displayName ?? targetMemberId}`,
      }),
    ];
    const assignedEvent = this.tryLockAndAssignGeneration(room, events);
    return { events, assignedEvent };
  }

  forceLockRound(
    roomId: string,
    hostId: string,
    roundId: number,
    revision: number,
  ): { events: ServerEnvelope[]; assignedEvent?: { targetMemberId: string; envelope: ServerEnvelope } } {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    if (room.round.state !== 'COLLECTING') {
      throw new RoomError('INVALID_STATE', `当前回合状态 (${room.round.state}) 不允许强制推进`);
    }
    if (room.round.roundId !== roundId || room.round.revision !== revision) {
      throw new RoomError('STALE_REVISION', '回合版本已过期，请刷新后重试');
    }
    const now = Date.now();
    for (const id of room.round.eligibleMemberIds) {
      const act = room.round.actions[id];
      if (!act || act.status === 'pending') {
        const m = room.members.get(id);
        room.round.actions[id] = {
          memberId: id,
          sceneId: m?.sceneId ?? 'scene_main',
          status: 'passed',
          content: '',
          updatedAt: now,
        };
      }
    }
    const events: ServerEnvelope[] = [
      this.emitEvent(room, 'round.changed', {
        round: room.round,
        reason: '房主强制推进回合',
      }),
    ];
    const assignedEvent = this.tryLockAndAssignGeneration(room, events);
    return { events, assignedEvent };
  }

  sendOocMessage(roomId: string, memberId: string, content: string): ServerEnvelope {
    const room = this.getRoom(roomId);
    const member = room.members.get(memberId);
    if (!member) throw new RoomError('UNAUTHORIZED', '成员不存在');
    const record: OocMessageRecord = {
      oocId: `ooc_${crypto.randomUUID()}`,
      seq: room.seq + 1,
      memberId,
      authorLabel: `${member.displayName} (${member.persona.name})`,
      content: content.trim(),
      createdAt: Date.now(),
    };
    room.oocMessages.push(record);
    if (room.oocMessages.length > MAX_OOC_MESSAGES) {
      room.oocMessages = room.oocMessages.slice(-MAX_OOC_MESSAGES);
    }
    return this.emitEvent(room, 'ooc.message', { message: record });
  }

  private refreshRoundDeadline(room: RoomInternalState): void {
    const timeoutSec = room.config.roundTimeoutSec ?? 0;
    room.round.deadlineAt = timeoutSec > 0 && room.round.state === 'COLLECTING' && room.members.size >= 2
      ? Date.now() + timeoutSec * 1000
      : null;
  }

  tickTimers(now = Date.now()): Array<{
    roomId: string;
    events: ServerEnvelope[];
    assignedEvent?: { targetMemberId: string; envelope: ServerEnvelope };
  }> {
    const results: Array<{
      roomId: string;
      events: ServerEnvelope[];
      assignedEvent?: { targetMemberId: string; envelope: ServerEnvelope };
    }> = [];

    for (const room of this.rooms.values()) {
      if (room.round.state === 'CLOSED') continue;

      // 1. Host disconnect grace timeout -> close room
      if (room.hostGraceDeadlineAt !== null && now >= room.hostGraceDeadlineAt) {
        const ev = this.closeRoom(room.roomId, room.hostMemberId, '房主断线超时，房间已关闭');
        results.push({ roomId: room.roomId, events: [ev] });
        continue;
      }

      if (room.activeLease && now >= room.activeLease.expiresAt) {
        const ev = this.failGeneration(room.roomId, room.hostMemberId, room.activeLease.generationId, '生成租约超时，请重试或退回收集');
        results.push({ roomId: room.roomId, events: [ev] });
      }

      // 2. Round collection deadline -> auto-pass pending members and lock
      if (
        room.round.state === 'COLLECTING' &&
        room.round.deadlineAt !== null &&
        room.round.deadlineAt !== undefined &&
        now >= room.round.deadlineAt
      ) {
        for (const id of room.round.eligibleMemberIds) {
          const act = room.round.actions[id];
          if (!act || act.status === 'pending') {
            const m = room.members.get(id);
            room.round.actions[id] = {
              memberId: id,
              sceneId: m?.sceneId ?? 'scene_main',
              status: 'passed',
              content: '',
              updatedAt: now,
            };
          }
        }
        const events: ServerEnvelope[] = [
          this.emitEvent(room, 'round.changed', {
            round: room.round,
            reason: '回合倒计时结束，未提交成员已自动跳过',
          }),
        ];
        const assignedEvent = this.tryLockAndAssignGeneration(room, events);
        results.push({ roomId: room.roomId, events, assignedEvent });
      }
    }

    return results;
  }

  unreadyAction(roomId: string, memberId: string, roundId: number, revision: number): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertRoundWritable(room, memberId, roundId, revision);
    const prev = room.round.actions[memberId];
    room.round.actions[memberId] = {
      memberId,
      sceneId: prev?.sceneId ?? room.members.get(memberId)!.sceneId,
      status: 'pending',
      content: '',
      updatedAt: Date.now(),
    };
    return this.emitEvent(room, 'round.changed', { round: room.round });
  }

  private assertRoundWritable(room: RoomInternalState, memberId: string, roundId: number, revision: number): void {
    if (room.round.state !== 'COLLECTING') {
      throw new RoomError('INVALID_STATE', `当前回合状态 (${room.round.state}) 不允许提交或撤回`);
    }
    if (room.round.roundId !== roundId) {
      throw new RoomError('STALE_REVISION', '回合号已过期');
    }
    if (room.round.revision !== revision) {
      throw new RoomError('STALE_REVISION', '状态版本已过期，请刷新后重试');
    }
    if (!room.round.eligibleMemberIds.includes(memberId)) {
      throw new RoomError('NOT_ELIGIBLE', '您本轮暂无行动资格（新成员将在下一轮生效）');
    }
  }

  private selectExecutor(room: RoomInternalState, advanceRotation = true): Member {
    const contextHash = room.config.storyConfig?.contextHash;
    const connectedOptIn = (id: string): Member | null => {
      const m = room.members.get(id);
      if (m && m.connected && m.api.optIn && (!contextHash || m.api.contextHash === contextHash)) return m;
      return null;
    };

    if (room.config.apiMode === 'host') {
      const host = connectedOptIn(room.hostMemberId);
      if (!host) {
        throw new RoomError('NO_AVAILABLE_EXECUTOR', '房主离线、未授权 API，或本地剧情配置与房间不符');
      }
      return host;
    }

    if (room.config.apiMode === 'assigned') {
      if (!room.config.assignedExecutorId) {
        throw new RoomError('NO_AVAILABLE_EXECUTOR', '未指定执行者');
      }
      const chosen = connectedOptIn(room.config.assignedExecutorId);
      if (!chosen) {
        throw new RoomError('NO_AVAILABLE_EXECUTOR', '指定的执行者已离线或未授权贡献 API');
      }
      return chosen;
    }

    // round_robin
    const order = room.config.turnOrder;
    for (let i = 0; i < order.length; i += 1) {
      const idx = (room.roundRobinIndex + i) % order.length;
      const candidate = connectedOptIn(order[idx]);
      if (candidate) {
        if (advanceRotation) room.roundRobinIndex = (idx + 1) % order.length;
        return candidate;
      }
    }
    throw new RoomError('NO_AVAILABLE_EXECUTOR', '没有在线且授权贡献 API 的成员');
  }

  private tryLockAndAssignGeneration(
    room: RoomInternalState,
    events: ServerEnvelope[],
  ): { targetMemberId: string; envelope: ServerEnvelope } | undefined {
    if (room.round.state !== 'COLLECTING' || room.members.size < 2 || !room.round.eligibleMemberIds.length) return undefined;
    const allReady = room.round.eligibleMemberIds.every((id) => {
      const act = room.round.actions[id];
      return act && (act.status === 'submitted' || act.status === 'passed');
    });
    if (!allReady) return undefined;

    let executor: Member;
    try {
      if (!room.members.get(room.hostMemberId)?.connected) {
        throw new RoomError('NO_AVAILABLE_EXECUTOR', '等待房主重连');
      }
      executor = this.selectExecutor(room);
    } catch (err) {
      room.round.state = 'FAILED';
      room.round.revision += 1;
      room.round.deadlineAt = null;
      room.round.lastError = err instanceof Error ? err.message : '无可用执行者';
      events.push(this.emitEvent(room, 'round.changed', { round: room.round }));
      return undefined;
    }

    // Atomic transition: COLLECTING -> LOCKED -> GENERATING
    room.round.state = 'GENERATING';
    room.round.revision += 1;
    room.fencingCounter += 1;
    const generationId = `gen_${crypto.randomBytes(6).toString('hex')}`;
    const leaseToken = crypto.randomBytes(16).toString('base64url');
    const entries = room.config.turnOrder.filter((id) => room.round.eligibleMemberIds.includes(id)).map((id) => {
      const member = room.members.get(id)!;
      const action = room.round.actions[id];
      return {
        ...action,
        displayName: member.displayName,
        characterName: member.persona.name,
        sceneName: room.scenes.get(action.sceneId)?.name,
        passed: action.status === 'passed',
      };
    });
    const occupiedScenes = Array.from(room.scenes.values()).filter((scene) =>
      [...room.members.values()].some((member) => member.sceneId === scene.sceneId),
    );
    const split = occupiedScenes.length > 1;
    const combinedText = formatCombinedPlayerActions(entries, split);
    const now = Date.now();
    const lease: GenerationLease = {
      generationId,
      roundId: room.round.roundId,
      revision: room.round.revision,
      fencingToken: room.fencingCounter,
      leaseToken,
      executorMemberId: executor.memberId,
      expiresAt: now + LEASE_TTL_MS,
      deadlineAt: now + GENERATION_TIMEOUT_MS,
      combinedText,
      entries,
      sceneIds: split ? occupiedScenes.map((scene) => scene.sceneId) : [],
      memberScenes: split ? Object.fromEntries([...room.members.values()].map((member) => [member.memberId, member.sceneId])) : {},
    };
    room.activeLease = lease;
    room.round.generationId = generationId;
    room.round.executorMemberId = executor.memberId;
    room.round.lastError = null;
    room.round.deadlineAt = null;

    events.push(this.emitEvent(room, 'round.changed', { round: room.round }));

    const directions = [];
    if (split) {
      directions.push('各场景信息仅限在场角色知晓。分别叙述每个场景，公共事件只写所有场景共同知晓的事实。');
      directions.push(`sceneOutputs 必须含这些场景 ID 对应的非空正文：${occupiedScenes.map((scene) => `${scene.sceneId} (${scene.name})`).join('、')}。`);
    }
    if (room.config.turnMode === 'ai_directed') {
      directions.push(`nextTurnMemberIds 可使用以下成员 ID，"ALL" 表示全员：${[...room.members.values()].map((member) => `${member.memberId} (${member.persona.name})`).join('、')}。`);
    }
    const combinedUserPrompt = directions.length
      ? `${combinedText}\n\n${directions.join('\n')}\n用 <stmp_output> 包裹 JSON 对象，字段为 publicContent、sceneOutputs、nextTurnMemberIds。`
      : combinedText;

    const payload = {
      roundId: room.round.roundId,
      revision: room.round.revision,
      generationId,
      leaseToken,
      fencingToken: lease.fencingToken,
      executorMemberId: executor.memberId,
      combinedUserPrompt,
      entries,
      scenes: occupiedScenes,
      latestVariables: room.latestVariables,
      config: room.config,
    };

    return {
      targetMemberId: executor.memberId,
      envelope: {
        protocolVersion: PROTOCOL_VERSION,
        type: 'generation.assigned',
        roomId: room.roomId,
        seq: 0,
        revision: room.round.revision,
        eventId: crypto.randomUUID(),
        payload,
      },
    };
  }

  heartbeatGeneration(roomId: string, memberId: string, roundId: number, generationId: string, leaseToken: string): void {
    const room = this.getRoom(roomId);
    const lease = room.activeLease;
    if (!lease || lease.expiresAt <= Date.now() || lease.roundId !== roundId || lease.generationId !== generationId || lease.leaseToken !== leaseToken || lease.executorMemberId !== memberId) {
      throw new RoomError('LEASE_EXPIRED', '生成租约无效或已过期');
    }
    lease.expiresAt = Math.min(Date.now() + LEASE_TTL_MS, lease.deadlineAt);
  }

  commitGenerationResult(
    roomId: string,
    memberId: string,
    input: {
      roundId: number;
      revision: number;
      generationId: string;
      leaseToken: string;
      fencingToken: number;
      rawText: string;
      variables?: VariableSnapshot;
    },
  ): ServerEnvelope {
    const room = this.getRoom(roomId);
    const lease = room.activeLease;

    if (room.round.state !== 'GENERATING' || !lease) {
      throw new RoomError('INVALID_STATE', '当前不在生成状态');
    }
    if (
      lease.expiresAt <= Date.now() ||
      lease.generationId !== input.generationId ||
      lease.leaseToken !== input.leaseToken ||
      lease.fencingToken !== input.fencingToken ||
      lease.executorMemberId !== memberId ||
      lease.roundId !== input.roundId ||
      lease.revision !== input.revision
    ) {
      throw new RoomError('LEASE_EXPIRED', '生成租约、fencingToken 或版本已失效，拒绝迟到提交');
    }

    if (!input.rawText.trim()) throw new RoomError('VALIDATION_ERROR', '剧情回复为空');
    const split = lease.sceneIds.length > 0;
    const parsed = split || room.config.turnMode === 'ai_directed'
      ? parseStructuredGenerationOutput(input.rawText, lease.sceneIds, [...room.members.keys()])
      : undefined;
    if (split && (!parsed?.matched || lease.sceneIds.some((id) => !Object.hasOwn(parsed.sceneOutputs, id)))) {
      throw new RoomError('VALIDATION_ERROR', '结构化回复缺少活跃场景的正文，保留本轮行动');
    }
    if (input.variables && (input.variables.roundId !== input.roundId || input.variables.revision !== input.revision ||
      (room.latestVariables && input.variables.mvuMode !== room.latestVariables.mvuMode))) {
      throw new RoomError('STALE_REVISION', '变量快照与当前回合、版本或已初始化框架不一致');
    }
    if (room.latestVariables && !input.variables) {
      throw new RoomError('VALIDATION_ERROR', '本轮缺少更新后的变量快照');
    }
    if (input.variables && crypto.createHash('sha256').update(JSON.stringify(input.variables.data)).digest('hex') !== input.variables.hash) {
      throw new RoomError('VALIDATION_ERROR', '变量快照摘要校验失败');
    }
    const variableMode = room.config.storyConfig?.mvuMode;
    if (variableMode && (input.variables?.mvuMode ?? 'none') !== variableMode) {
      throw new RoomError('VALIDATION_ERROR', '变量快照与房间启用的变量模式不符');
    }
    const now = Date.now();
    const nextMessageSeq = (room.messages.at(-1)?.seq ?? 0) + 1;

    const userMsg: ChatMessageRecord = {
      messageId: `msg_${crypto.randomUUID()}`,
      seq: nextMessageSeq,
      roundId: room.round.roundId,
      sceneId: 'scene_global',
      role: 'user',
      authorLabel: '全体玩家',
      content: lease.combinedText,
      createdAt: now,
      extra: { actions: lease.entries },
    };

    const aiMsg: ChatMessageRecord = {
      messageId: `msg_${crypto.randomUUID()}`,
      seq: nextMessageSeq + 1,
      roundId: room.round.roundId,
      sceneId: 'scene_global',
      role: 'assistant',
      authorMemberId: memberId,
      authorLabel: room.config.storyConfig?.characterName ?? 'AI 叙事',
      content: input.rawText,
      createdAt: now + 1,
      extra: parsed ? {
        publicContent: parsed.publicContent,
        sceneOutputs: parsed.sceneOutputs,
        ...(lease.sceneIds.length ? {
          memberScenes: lease.memberScenes,
          sceneNames: Object.fromEntries(lease.sceneIds.map((id) => [id, room.scenes.get(id)?.name ?? id])),
        } : {}),
      } : undefined,
      variables: input.variables,
    };

    const nextRoundId = room.round.roundId + 1;
    const directed = room.config.turnMode === 'ai_directed' ? parsed?.nextTurnMemberIds : undefined;
    const nextEligible = directed?.length ? directed : Array.from(room.members.keys());
    const nextActions: Record<string, SubmittedAction> = {};
    for (const id of nextEligible) {
      const m = room.members.get(id)!;
      nextActions[id] = {
        memberId: id,
        sceneId: m.sceneId,
        status: 'pending',
        content: '',
        updatedAt: now,
      };
    }

    const previousRound = room.round;
    const previousVariables = room.latestVariables;
    room.messages.push(userMsg, aiMsg);
    if (input.variables) room.latestVariables = input.variables;
    room.activeLease = null;
    room.round = {
      roundId: nextRoundId,
      state: previousRound.pauseAfterGeneration ? 'PAUSED' : 'COLLECTING',
      revision: room.round.revision + 1,
      eligibleMemberIds: nextEligible,
      actions: nextActions,
      generationId: null,
      executorMemberId: null,
      expectedNextMemberIds: directed ?? [],
      lastError: null,
    };
    this.refreshRoundDeadline(room);
    try {
      return this.emitEvent(room, 'turn.committed', {
        committedRoundId: input.roundId,
        generationId: input.generationId,
        userMessage: userMsg,
        assistantMessage: { ...aiMsg, variables: undefined },
        variables: room.latestVariables,
        nextRound: room.round,
      });
    } catch (error) {
      room.messages.length -= 2;
      room.latestVariables = previousVariables;
      room.round = previousRound;
      room.activeLease = lease;
      throw error;
    }
  }

  failGeneration(roomId: string, actorId: string, generationId: string, reason: string, leaseToken?: string): ServerEnvelope {
    const room = this.getRoom(roomId);
    const isHost = actorId === room.hostMemberId;
    const isExecutor = room.activeLease?.executorMemberId === actorId && room.activeLease.leaseToken === leaseToken;
    if (!isHost && !isExecutor) {
      throw new RoomError('FORBIDDEN', '无权中止生成');
    }
    if (room.round.state !== 'GENERATING' || room.round.generationId !== generationId) {
      throw new RoomError('INVALID_STATE', '当前没有匹配的生成任务');
    }
    room.activeLease = null;
    delete room.round.pauseAfterGeneration;
    room.round.state = 'FAILED';
    room.round.revision += 1;
    room.round.generationId = null;
    room.round.executorMemberId = null;
    room.round.lastError = reason;
    return this.emitEvent(room, 'round.changed', { round: room.round });
  }

  retryRound(roomId: string, hostId: string): { events: ServerEnvelope[]; assignedEvent?: { targetMemberId: string; envelope: ServerEnvelope } } {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    this.assertRoomUnparked(room);
    if (room.round.state !== 'FAILED') {
      throw new RoomError('INVALID_STATE', '仅 FAILED 状态可重试');
    }
    room.round.state = 'COLLECTING';
    room.round.revision += 1;
    this.refreshRoundDeadline(room);
    const events: ServerEnvelope[] = [this.emitEvent(room, 'round.changed', { round: room.round })];
    const assignedEvent = this.tryLockAndAssignGeneration(room, events);
    return { events, assignedEvent };
  }

  reopenRound(roomId: string, hostId: string): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    this.assertRoomUnparked(room);
    if (room.round.state !== 'FAILED' && room.round.state !== 'GENERATING' && room.round.state !== 'PAUSED') {
      throw new RoomError('INVALID_STATE', '当前状态无法退回收集');
    }
    room.activeLease = null;
    delete room.round.pauseAfterGeneration;
    room.round.state = 'COLLECTING';
    room.round.revision += 1;
    room.round.generationId = null;
    room.round.executorMemberId = null;
    room.round.lastError = null;
    this.refreshRoundDeadline(room);
    return this.emitEvent(room, 'round.changed', { round: room.round });
  }

  pauseRoom(roomId: string, hostId: string): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    if (room.round.state !== 'COLLECTING' && room.round.state !== 'GENERATING') {
      throw new RoomError('INVALID_STATE', '当前状态不能暂停');
    }
    room.activeLease = null;
    delete room.round.pauseAfterGeneration;
    room.round.state = 'PAUSED';
    room.round.revision += 1;
    room.round.generationId = null;
    room.round.executorMemberId = null;
    room.round.deadlineAt = null;
    return this.emitEvent(room, 'round.changed', { round: room.round });
  }

  prepareGenerationSwitch(roomId: string, hostId: string): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    if (room.round.state === 'COLLECTING') return this.pauseRoom(roomId, hostId);
    if (room.round.state !== 'GENERATING') throw new RoomError('INVALID_STATE', '当前回合无需预约暂停');

    const previousRound = room.round;
    room.round = { ...previousRound, pauseAfterGeneration: true };
    try {
      return this.emitEvent(room, 'round.changed', { round: room.round });
    } catch (error) {
      room.round = previousRound;
      throw error;
    }
  }

  resumeRoom(roomId: string, hostId: string): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    this.assertRoomUnparked(room);
    if (room.round.state !== 'PAUSED') {
      throw new RoomError('INVALID_STATE', '房间未处于暂停状态');
    }
    room.round.state = 'COLLECTING';
    room.round.revision += 1;
    room.round.lastError = null;
    this.refreshRoundDeadline(room);
    return this.emitEvent(room, 'round.changed', { round: room.round });
  }

  parkRoom(roomId: string, hostId: string): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    this.assertUnfrozen(room);
    this.assertRoomUnparked(room);
    const previousRound = room.round;
    room.parked = true;
    if (previousRound.state === 'COLLECTING') {
      room.round = { ...previousRound, state: 'PAUSED', revision: previousRound.revision + 1, deadlineAt: null };
    }
    const now = Date.now();
    try {
      return this.emitEvent(room, 'room.parked', { parked: true, round: room.round }, undefined,
        () => this.storage.extendRoomSessions(roomId, now, now + PARKED_SESSION_MS));
    } catch (error) {
      room.parked = false;
      room.round = previousRound;
      throw error;
    }
  }

  wakeRoom(roomId: string, hostId: string): RoomUpdate {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    if (!room.parked || room.round.state === 'CLOSED') throw new RoomError('INVALID_STATE', '房间没有暂停留房');
    if (Array.from(room.members.values()).filter((member) => member.connected).length < 2) {
      throw new RoomError('INVALID_STATE', '至少两名成员返回后才能恢复本局');
    }
    const previousRound = room.round;
    room.parked = false;
    if (previousRound.state === 'PAUSED') {
      room.round = { ...previousRound, state: 'COLLECTING', revision: previousRound.revision + 1, lastError: null };
      this.refreshRoundDeadline(room);
    }
    let event;
    try {
      event = this.emitEvent(room, 'room.parked', { parked: false, round: room.round });
    } catch (error) {
      room.parked = true;
      room.round = previousRound;
      throw error;
    }
    const events = [event];
    return { events, assignedEvent: this.tryLockAndAssignGeneration(room, events) };
  }

  updateMember(
    roomId: string,
    memberId: string,
    patch: { displayName?: string; persona?: Persona; api?: ApiCapability; storyBundleHash?: string | null },
  ): ServerEnvelope {
    const room = this.getRoom(roomId);
    const member = room.members.get(memberId);
    if (!member) throw new RoomError('UNAUTHORIZED', '成员不存在');
    if (patch.storyBundleHash && patch.storyBundleHash !== room.config.storyBundleHash) {
      throw new RoomError('STALE_REVISION', '房主已更换剧情包，请重新检查');
    }
    if (patch.displayName) member.displayName = patch.displayName;
    if (patch.persona) member.persona = patch.persona;
    if (patch.api) member.api = patch.api;
    if (patch.storyBundleHash !== undefined) member.storyBundleHash = patch.storyBundleHash ?? undefined;
    return this.emitEvent(room, 'member.changed', { action: 'updated', member });
  }

  updateConfig(
    roomId: string,
    hostId: string,
    patch: { apiMode?: ApiMode; assignedExecutorId?: string | null; allowSceneSplit?: boolean; storyConfig?: ConfigRevision['storyConfig']; turnMode?: TurnMode; roundTimeoutSec?: number; hostGraceSec?: number },
    bundle?: { hash: string; data: Buffer },
  ): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    this.assertUnfrozen(room);
    const mode = patch.apiMode ?? room.config.apiMode;
    const executor = patch.assignedExecutorId !== undefined ? patch.assignedExecutorId : room.config.assignedExecutorId;
    const generationConfigChanged = mode !== room.config.apiMode || executor !== room.config.assignedExecutorId ||
      (patch.storyConfig && (patch.storyConfig.contextHash !== room.config.storyConfig?.contextHash ||
        patch.storyConfig.mvuMode !== room.config.storyConfig?.mvuMode));
    if (generationConfigChanged && room.round.state === 'COLLECTING' && Object.values(room.round.actions).some((action) => action.status !== 'pending')) {
      throw new RoomError('INVALID_STATE', '请在无人准备的回合边界或生成失败后切换 API 和剧情配置');
    }
    if (room.latestVariables && patch.storyConfig?.mvuMode && patch.storyConfig.mvuMode !== room.latestVariables.mvuMode) {
      throw new RoomError('INVALID_STATE', '已写入变量快照的存档需沿用原变量模式');
    }
    if (mode === 'assigned' && (!executor || !room.members.get(executor)?.api.optIn)) {
      throw new RoomError('NO_AVAILABLE_EXECUTOR', '请指定已自愿授权 API 的房间成员');
    }
    if (patch.allowSceneSplit === false && room.scenes.size > 1) {
      throw new RoomError('INVALID_STATE', '关闭分头行动前请先合并场景');
    }
    if (bundle && room.round.state !== 'LOBBY') {
      const current = room.config.storyConfig;
      const candidate = patch.storyConfig;
      const before = current?.contextHashes;
      const after = candidate?.contextHashes;
      if (!before || !after || before.card !== after.card || before.lore !== after.lore || before.regex !== after.regex ||
          before.preset === after.preset || (current?.mvuMode ?? 'none') !== (candidate?.mvuMode ?? 'none') ||
          current?.characterName !== candidate?.characterName) {
        throw new RoomError('INVALID_STATE', '开局后只能发布生成预设变更，角色卡、世界书、正则和变量模式须一致');
      }
    }
    const previousConfig = bundle && { ...room.config };
    if (patch.storyConfig && (patch.storyConfig.contextHash !== room.config.storyConfig?.contextHash ||
        patch.storyConfig.mvuMode !== room.config.storyConfig?.mvuMode)) {
      delete room.config.storyBundleHash;
    }
    if (bundle) room.config.storyBundleHash = bundle.hash;
    if (patch.apiMode) room.config.apiMode = patch.apiMode;
    if (patch.assignedExecutorId !== undefined) room.config.assignedExecutorId = patch.assignedExecutorId;
    if (patch.allowSceneSplit !== undefined) room.config.allowSceneSplit = patch.allowSceneSplit;
    if (patch.storyConfig !== undefined) room.config.storyConfig = patch.storyConfig;
    if (patch.turnMode !== undefined) room.config.turnMode = patch.turnMode;
    if (patch.hostGraceSec !== undefined) room.config.hostGraceSec = patch.hostGraceSec;
    if (patch.roundTimeoutSec !== undefined) {
      room.config.roundTimeoutSec = patch.roundTimeoutSec;
      this.refreshRoundDeadline(room);
    }
    room.config.configRevision += 1;
    const event = { config: room.config, round: room.round };
    if (!bundle) return this.emitEvent(room, 'config.changed', event);
    try {
      return this.emitEvent(room, 'config.changed', event, undefined, () => {
        this.storage.saveStoryBundle(roomId, bundle.hash, bundle.data);
      });
    } catch (error) {
      if (previousConfig) room.config = previousConfig;
      throw error;
    }
  }

  createScene(roomId: string, hostId: string, name: string, description = ''): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    this.assertUnfrozen(room);
    if (!room.config.allowSceneSplit || room.scenes.size >= MAX_ROOM_MEMBERS) {
      throw new RoomError('INVALID_STATE', '未启用分头行动，或已达到场景数量上限');
    }
    const scene: Scene = {
      sceneId: `scene_${crypto.randomBytes(4).toString('hex')}`,
      name,
      description,
      createdAt: Date.now(),
    };
    room.scenes.set(scene.sceneId, scene);
    return this.emitEvent(room, 'scene.changed', { action: 'created', scene, scenes: Array.from(room.scenes.values()) });
  }

  moveMemberScene(roomId: string, hostId: string, memberId: string, targetSceneId: string): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    this.assertUnfrozen(room);
    const member = room.members.get(memberId);
    if (!member) throw new RoomError('ROOM_NOT_FOUND', '目标成员不存在');
    if (!room.scenes.has(targetSceneId)) throw new RoomError('VALIDATION_ERROR', '目标场景不存在');
    member.sceneId = targetSceneId;
    delete room.sceneMoveRequests[memberId];
    if (room.round.actions[memberId]) {
      room.round.actions[memberId].sceneId = targetSceneId;
    }
    return this.emitEvent(room, 'scene.changed', { action: 'moved', memberId, targetSceneId, member, round: room.round, sceneMoveRequests: room.sceneMoveRequests });
  }

  requestSceneMove(roomId: string, memberId: string, targetSceneId: string): ServerEnvelope {
    const room = this.getRoom(roomId);
    const member = room.members.get(memberId);
    if (!member || member.sceneId === targetSceneId || !room.scenes.has(targetSceneId)) {
      throw new RoomError('VALIDATION_ERROR', '请选择与当前不同的有效场景');
    }
    room.sceneMoveRequests[memberId] = targetSceneId;
    return this.emitEvent(room, 'scene.changed', { action: 'requested', sceneMoveRequests: room.sceneMoveRequests });
  }

  renameScene(roomId: string, hostId: string, sceneId: string, name: string): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    this.assertUnfrozen(room);
    const scene = room.scenes.get(sceneId);
    if (!scene) throw new RoomError('VALIDATION_ERROR', '目标场景不存在');
    scene.name = name;
    return this.emitEvent(room, 'scene.changed', { action: 'renamed', scenes: [...room.scenes.values()] });
  }

  mergeScenes(roomId: string, hostId: string, sourceSceneId: string, targetSceneId: string): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    this.assertUnfrozen(room);
    if (sourceSceneId === targetSceneId) throw new RoomError('VALIDATION_ERROR', '不能合并相同场景');
    const source = room.scenes.get(sourceSceneId);
    if (!source || !room.scenes.has(targetSceneId)) {
      throw new RoomError('VALIDATION_ERROR', '场景不存在');
    }
    for (const m of room.members.values()) {
      if (m.sceneId === sourceSceneId) {
        m.sceneId = targetSceneId;
        if (room.round.actions[m.memberId]) {
          room.round.actions[m.memberId].sceneId = targetSceneId;
        }
      }
    }
    for (const [memberId, requestedScene] of Object.entries(room.sceneMoveRequests)) {
      if (requestedScene === sourceSceneId) delete room.sceneMoveRequests[memberId];
    }
    room.mergedScenes.push({ ...source, mergedInto: targetSceneId });
    room.scenes.delete(sourceSceneId);
    return this.emitEvent(room, 'scene.changed', {
      action: 'merged',
      sourceSceneId,
      targetSceneId,
      scenes: Array.from(room.scenes.values()),
      mergedScenes: room.mergedScenes,
      sceneMoveRequests: room.sceneMoveRequests,
      members: Array.from(room.members.values()),
      round: room.round,
    });
  }

  transferHost(roomId: string, hostId: string, newHostId: string): ServerEnvelope {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    const oldHost = room.members.get(hostId)!;
    const nextHost = room.members.get(newHostId);
    if (!nextHost?.connected || newHostId === hostId) throw new RoomError('VALIDATION_ERROR', '请选择其他在线成员接任房主');
    this.assertUnfrozen(room);
    oldHost.role = 'player';
    nextHost.role = 'host';
    room.hostMemberId = newHostId;
    return this.emitEvent(room, 'member.changed', { action: 'host_transferred', hostMemberId: newHostId, members: Array.from(room.members.values()) });
  }

  kickMember(roomId: string, hostId: string, targetMemberId: string): RoomUpdate {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    if (targetMemberId === hostId) throw new RoomError('VALIDATION_ERROR', '房主不能踢出自己');
    return this.removeMember(room, targetMemberId, 'kicked');
  }

  leaveRoom(roomId: string, memberId: string): RoomUpdate {
    const room = this.getRoom(roomId);
    if (memberId === room.hostMemberId) return { events: [this.closeRoom(roomId, memberId)] };
    return this.removeMember(room, memberId, 'left');
  }

  private removeMember(room: RoomInternalState, targetMemberId: string, action: 'kicked' | 'left'): RoomUpdate {
    if (!room.members.has(targetMemberId)) throw new RoomError('VALIDATION_ERROR', '成员不存在');
    room.members.delete(targetMemberId);
    room.config.turnOrder = room.config.turnOrder.filter((id) => id !== targetMemberId);
    room.round.eligibleMemberIds = room.round.eligibleMemberIds.filter((id) => id !== targetMemberId);
    delete room.round.actions[targetMemberId];
    delete room.sceneMoveRequests[targetMemberId];
    if (!room.round.eligibleMemberIds.length && ['COLLECTING', 'PAUSED'].includes(room.round.state)) {
      const now = Date.now();
      room.round.eligibleMemberIds = [...room.members.keys()];
      room.round.expectedNextMemberIds = [];
      room.round.actions = Object.fromEntries([...room.members.values()].map(({ memberId, sceneId }) =>
        [memberId, { memberId, sceneId, status: 'pending', content: '', updatedAt: now }]));
      room.round.revision += 1;
      this.refreshRoundDeadline(room);
    }
    if (room.activeLease?.executorMemberId === targetMemberId) {
      room.activeLease = null;
      delete room.round.pauseAfterGeneration;
      room.round.state = 'FAILED';
      room.round.revision += 1;
      room.round.generationId = null;
      room.round.executorMemberId = null;
      room.round.lastError = '执行者已离开，请切换执行者或退回收集';
    }
    if (room.members.size < 2 && room.round.state === 'COLLECTING') room.round.deadlineAt = null;
    const events = [this.emitEvent(room, 'member.changed', {
      action, memberId: targetMemberId, round: room.round, sceneMoveRequests: room.sceneMoveRequests,
    }, undefined, () => this.storage.revokeSessions(room.roomId, targetMemberId))];
    return { events, assignedEvent: this.tryLockAndAssignGeneration(room, events) };
  }

  rotateInviteCode(roomId: string, hostId: string): string {
    const room = this.getRoom(roomId);
    this.assertHost(room, hostId);
    this.inviteIndex.delete(room.inviteCode);
    room.inviteCode = generateInviteCode();
    this.inviteIndex.set(room.inviteCode, room.roomId);
    this.persist(room);
    return room.inviteCode;
  }

  private assertHost(room: RoomInternalState, memberId: string): void {
    if (room.hostMemberId !== memberId) {
      throw new RoomError('FORBIDDEN', '仅房主可执行此操作');
    }
  }

  private assertRoomUnparked(room: RoomInternalState): void {
    if (room.parked) throw new RoomError('INVALID_STATE', '房间已暂停留房，请由房主恢复本局');
  }

  private assertUnfrozen(room: RoomInternalState): void {
    if (room.round.state === 'GENERATING' || room.round.state === 'LOCKED' || room.round.state === 'COMMITTING' || room.round.state === 'CLOSED') {
      throw new RoomError('INVALID_STATE', '请等待当前生成结束后操作');
    }
  }
}
