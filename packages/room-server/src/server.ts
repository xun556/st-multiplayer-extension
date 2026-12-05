import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import {
  ClientEnvelopeSchema,
  ConfigUpdatePayloadSchema,
  GenerationClaimPayloadSchema,
  GenerationFailPayloadSchema,
  GenerationResultPayloadSchema,
  MAX_MESSAGE_BYTES,
  MAX_ROOM_MEMBERS,
  MAX_STORY_BUNDLE_BYTES,
  MemberUpdatePayloadSchema,
  PROTOCOL_VERSION,
  RoomCreatePayloadSchema,
  RoomJoinPayloadSchema,
  RoomResumePayloadSchema,
  RoomSnapshotSchema,
  RoundForcePassPayloadSchema,
  RoundRevisionPayloadSchema,
  RoundSubmitPayloadSchema,
  SceneCreatePayloadSchema,
  SceneMergePayloadSchema,
  SceneMovePayloadSchema,
  StoryBundleSchema,
  OocSendPayloadSchema,
  type ServerEnvelope,
} from '@st-mp/protocol';
import { z } from 'zod';
import { RoomError, RoomManager, type RoomInternalState } from './roomManager.js';
import { RoomStorage } from './storage.js';

const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

function parseArchive(input: unknown) {
  const { snapshot } = z.object({ formatVersion: z.literal(1), snapshot: RoomSnapshotSchema }).parse(input);
  if (!snapshot.scenes.length || snapshot.scenes.length > MAX_ROOM_MEMBERS ||
    new Set(snapshot.scenes.map((scene) => scene.sceneId)).size !== snapshot.scenes.length ||
    snapshot.scenes.some((scene) => !/^scene_[a-z0-9]+$/.test(scene.sceneId)) ||
    snapshot.messages.length % 2 || new Set(snapshot.messages.map((message) => message.messageId)).size !== snapshot.messages.length ||
    snapshot.messages.some((message, index, messages) => message.seq <= (messages[index - 1]?.seq ?? 0) ||
      message.role !== (index % 2 ? 'assistant' : 'user') || (index % 2 === 1 && message.roundId !== messages[index - 1].roundId) ||
      (index % 2 === 0 && index > 0 && message.roundId <= messages[index - 1].roundId))) {
    throw new RoomError('VALIDATION_ERROR', '存档消息或场景结构无效');
  }
  const validVariables = (variables: NonNullable<typeof snapshot.latestVariables>, roundId: number | undefined) =>
    variables.roundId === roundId && variables.hash === crypto.createHash('sha256').update(JSON.stringify(variables.data)).digest('hex');
  if ((snapshot.latestVariables && !validVariables(snapshot.latestVariables, snapshot.messages.at(-1)?.roundId)) ||
    snapshot.messages.some((message) => message.variables && !validVariables(message.variables, message.roundId))) {
    throw new RoomError('VALIDATION_ERROR', '存档变量与回合或摘要不一致');
  }
  return snapshot;
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function matchesImageType(data: Buffer, type: string): boolean {
  if (type === 'image/png') return data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (type === 'image/jpeg') return data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
  return type === 'image/webp' && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP';
}

interface ConnectionSession {
  ws: WebSocket;
  roomId: string | null;
  memberId: string | null;
  remoteIp: string;
  sessionToken: string | null;
  alive: boolean;
}

export interface RoomServerOptions {
  port?: number;
  host?: string;
  dbPath?: string;
  allowedOrigins?: string[];
  closedRetentionDays?: number;
}

export class RoomServer {
  public readonly storage: RoomStorage;
  public readonly manager: RoomManager;
  private httpServer: http.Server;
  private wss: WebSocketServer;
  private connections = new Set<ConnectionSession>();
  private rateLimitMap = new Map<string, { count: number; resetAt: number }>();
  private timer?: ReturnType<typeof setInterval>;
  private lastSocketCheck = 0;
  private lastCleanup = 0;

  constructor(private readonly options: RoomServerOptions = {}) {
    this.storage = new RoomStorage(options.dbPath ?? ':memory:');
    this.manager = new RoomManager(this.storage);
    this.httpServer = http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
      void this.handleHttp(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });

    this.wss = new WebSocketServer({
      server: this.httpServer,
      maxPayload: MAX_MESSAGE_BYTES,
    });

    this.wss.on('connection', (ws, req) => this.handleConnection(ws, req));
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, protocolVersion: PROTOCOL_VERSION }));
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const assetPath = url.pathname.match(/^\/api\/assets\/(room_[a-f0-9]{12})(?:\/([a-f0-9]{64}))?$/);
    const archivePath = url.pathname.match(/^\/api\/archives\/(room_[a-f0-9]{12})$/);
    const historyPath = url.pathname.match(/^\/api\/history\/(room_[a-f0-9]{12})$/);
    const storyPath = url.pathname.match(/^\/api\/story\/(room_[a-f0-9]{12})$/);
    const roomId = assetPath?.[1] ?? archivePath?.[1] ?? historyPath?.[1] ?? storyPath?.[1];
    const importing = url.pathname === '/api/archives/import';
    if (!roomId && !importing) { res.writeHead(404).end(); return; }
    const origin = req.headers.origin;
    if (origin) {
      if (this.options.allowedOrigins?.length && !this.options.allowedOrigins.includes(origin)) {
        res.writeHead(403).end();
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST' }).end();
      return;
    }
    if (importing && req.method === 'POST') {
      if (!this.checkRateLimit(`import:${req.socket.remoteAddress ?? 'unknown'}`, 3)) { res.writeHead(429).end(); return; }
      const length = Number(req.headers['content-length']);
      if (!Number.isInteger(length) || length <= 0 || length > MAX_ARCHIVE_BYTES) { res.writeHead(413).end(); return; }
      const body = await readBody(req);
      try {
        const input = JSON.parse(body.toString('utf8'));
        const payload = RoomCreatePayloadSchema.parse(input);
        const archive = parseArchive(input.archive);
        const { sessionToken } = this.manager.createRoom(payload, archive);
        res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ sessionToken }));
      } catch (error) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: error instanceof RoomError ? error.message : '存档格式不正确' }));
      }
      return;
    }
    if (!roomId) { res.writeHead(405).end(); return; }
    const token = req.headers.authorization?.match(/^Bearer ([\w-]{32})$/i)?.[1];
    const session = token ? this.storage.getSession(token) : null;
    if (!session || session.roomId !== roomId) { res.writeHead(401).end(); return; }
    const room = this.manager.getRoom(roomId);
    if (room.round.state === 'CLOSED' || !room.members.has(session.memberId)) { res.writeHead(403).end(); return; }

    if (storyPath && req.method === 'GET') {
      const bundle = room.config.storyBundleHash && this.storage.getStoryBundle(roomId);
      if (!bundle || bundle.sha256 !== room.config.storyBundleHash) { res.writeHead(404).end(); return; }
      res.writeHead(200, {
        'Content-Type': bundle.mimeType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      });
      res.end(Buffer.from(bundle.data));
      return;
    }
    if (storyPath && req.method === 'POST') {
      if (session.memberId !== room.hostMemberId) { res.writeHead(403).end(); return; }
      if (!this.checkRateLimit(`story:${session.memberId}`, 12)) { res.writeHead(429).end(); return; }
      const length = Number(req.headers['content-length']);
      if (!Number.isInteger(length) || length <= 0 || length > MAX_STORY_BUNDLE_BYTES) { res.writeHead(413).end(); return; }
      const body = await readBody(req);
      if (body.length !== length) { res.writeHead(400).end(); return; }
      if (!token || !this.storage.getSession(token) || room.hostMemberId !== session.memberId) {
        res.writeHead(403).end();
        return;
      }
      let bundle;
      try {
        bundle = StoryBundleSchema.parse(JSON.parse(body.toString('utf8')));
        const contextHash = crypto.createHash('sha256').update(JSON.stringify(bundle.storyConfig.contextHashes)).digest('hex');
        if (bundle.card.name !== bundle.storyConfig.characterName || contextHash !== bundle.storyConfig.contextHash) {
          throw new Error('invalid story digest');
        }
        if (room.round.state !== 'LOBBY' && bundle.storyConfig.contextHashes.preset !==
            crypto.createHash('sha256').update(JSON.stringify({ format: 'openai', preset: bundle.preset })).digest('hex')) {
          throw new Error('invalid preset digest');
        }
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: '剧情包格式或配置摘要不正确' }));
        return;
      }
      const data = Buffer.from(JSON.stringify(bundle));
      const hash = crypto.createHash('sha256').update(data).digest('hex');
      try {
        const event = this.manager.updateConfig(roomId, session.memberId, { storyConfig: bundle.storyConfig }, { hash, data });
        this.broadcast(roomId, event);
        res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify({ hash }));
      } catch (error) {
        if (!(error instanceof RoomError)) throw error;
        res.writeHead(409, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: error.message }));
      }
      return;
    }
    if (archivePath && req.method === 'GET') {
      if (session.memberId !== room.hostMemberId) { res.writeHead(403).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(this.manager.exportRoom(roomId, session.memberId)));
      return;
    }
    if (historyPath && req.method === 'GET') {
      const after = Number(url.searchParams.get('after') ?? '0');
      const through = Number(url.searchParams.get('through'));
      if (!Number.isSafeInteger(after) || !Number.isSafeInteger(through) || after < 0 || through < after) {
        res.writeHead(400).end();
        return;
      }
      const messages = [];
      let bytes = 0;
      for (const record of room.messages) {
        if (record.seq <= after) continue;
        if (record.seq > through || messages.length >= 32 || bytes >= 512 * 1024) break;
        messages.push(record);
        bytes += Buffer.byteLength(JSON.stringify(record));
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ messages }));
      return;
    }
    const assetId = assetPath?.[2];
    if (assetId && req.method === 'GET') {
      const asset = this.storage.getAsset(roomId, assetId);
      if (!asset) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': asset.mimeType, 'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff' });
      res.end(Buffer.from(asset.data));
      return;
    }
    if (assetPath && !assetId && req.method === 'POST') {
      if (!this.checkRateLimit(`assets:${session.memberId}`, 12)) { res.writeHead(429).end(); return; }
      const length = Number(req.headers['content-length']);
      if (!Number.isInteger(length) || length <= 0 || length > MAX_ASSET_BYTES) { res.writeHead(413).end(); return; }
      const type = req.headers['content-type'] ?? '';
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(type)) { res.writeHead(415).end(); return; }
      const data = await readBody(req);
      if (data.length !== length || !matchesImageType(data, type)) { res.writeHead(415).end(); return; }
      if (!this.storage.getSession(token!) || !room.members.has(session.memberId) || this.manager.getRoom(roomId).round.state === 'CLOSED') {
        res.writeHead(403).end();
        return;
      }
      const hash = crypto.createHash('sha256').update(data).digest('hex');
      if (this.storage.countAssets(roomId) >= 48 && !this.storage.getAsset(roomId, hash)) { res.writeHead(409).end(); return; }
      this.storage.saveAsset(roomId, hash, type, hash, data);
      res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ assetId: hash, hash, url: `/api/assets/${roomId}/${hash}` }));
      return;
    }
    res.writeHead(405).end();
  }

  private snapshotPayload(room: RoomInternalState, memberId: string) {
    const snapshot = this.manager.toSnapshot(room, room.hostMemberId === memberId);
    const paged = room.messages.length > 32 || Buffer.byteLength(JSON.stringify(room.messages)) > 512 * 1024;
    if (!paged) return { memberId, snapshot };
    return { memberId, snapshot: { ...snapshot, messages: [] }, historyThroughSeq: room.messages.at(-1)?.seq };
  }

  private checkRateLimit(key: string, maxPerMinute = 120): boolean {
    const now = Date.now();
    const bucket = this.rateLimitMap.get(key);
    if (!bucket || bucket.resetAt < now) {
      this.rateLimitMap.set(key, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    if (bucket.count >= maxPerMinute) return false;
    bucket.count += 1;
    return true;
  }

  private sendRaw(ws: WebSocket, msg: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private sendError(ws: WebSocket, roomId: string, requestId: string | undefined, code: string, message: string): void {
    this.sendRaw(ws, {
      protocolVersion: PROTOCOL_VERSION,
      type: 'error',
      roomId,
      requestId,
      seq: 0,
      revision: 0,
      eventId: crypto.randomUUID(),
      payload: { code, message },
    });
  }

  private broadcast(roomId: string, envelope: ServerEnvelope): void {
    const { action, memberId, round } = envelope.payload as { action?: string; memberId?: string; round?: { state: string } };
    const removed = envelope.type === 'member.changed' && (action === 'left' || action === 'kicked') ? memberId : undefined;
    for (const conn of this.connections) {
      if (conn.roomId === roomId) {
        this.sendRaw(conn.ws, envelope);
        if (round?.state === 'CLOSED' || conn.memberId === removed) this.detach(conn);
      }
    }
  }

  private publish(roomId: string, result: {
    events: ServerEnvelope[];
    assignedEvent?: { targetMemberId: string; envelope: ServerEnvelope };
  }): void {
    for (const event of result.events) this.broadcast(roomId, event);
    if (result.assignedEvent) {
      this.sendToMember(roomId, result.assignedEvent.targetMemberId, result.assignedEvent.envelope);
    }
  }

  private detach(session: ConnectionSession): void {
    session.roomId = null;
    session.memberId = null;
    session.sessionToken = null;
  }

  private tick(): void {
    const now = Date.now();
    for (const result of this.manager.tickTimers(now)) this.publish(result.roomId, result);
    const retention = this.options.closedRetentionDays ?? 0;
    if (retention > 0 && now - this.lastCleanup >= 3_600_000) {
      this.manager.purgeClosedRooms(now - retention * 86_400_000);
      this.lastCleanup = now;
    }
    if (now - this.lastSocketCheck < 30_000) return;
    this.lastSocketCheck = now;
    for (const session of this.connections) {
      if (!session.alive) {
        session.ws.terminate();
      } else if (session.ws.readyState === WebSocket.OPEN) {
        session.alive = false;
        session.ws.ping();
      }
    }
    for (const [key, bucket] of this.rateLimitMap) {
      if (bucket.resetAt < now) this.rateLimitMap.delete(key);
    }
  }

  private sendToMember(roomId: string, memberId: string, envelope: ServerEnvelope): void {
    for (const conn of this.connections) {
      if (conn.roomId === roomId && conn.memberId === memberId) {
        this.sendRaw(conn.ws, envelope);
      }
    }
  }

  private handleConnection(ws: WebSocket, req: http.IncomingMessage): void {
    const origin = req.headers.origin;
    if (this.options.allowedOrigins && this.options.allowedOrigins.length > 0 && origin) {
      if (!this.options.allowedOrigins.includes(origin)) {
        ws.close(1008, 'Origin not allowed');
        return;
      }
    }

    const remoteIp = req.socket.remoteAddress ?? 'unknown';
    const session: ConnectionSession = { ws, roomId: null, memberId: null, remoteIp, sessionToken: null, alive: true };
    this.connections.add(session);
    ws.on('pong', () => { session.alive = true; });
    ws.on('error', () => ws.terminate());

    ws.on('message', (data) => {
      try {
        const key = session.memberId ? `member:${session.memberId}` : `unauth:${remoteIp}`;
        if (!this.checkRateLimit(key, 300)) {
          this.sendError(ws, session.roomId ?? '', undefined, 'RATE_LIMITED', '请求过于频繁');
          return;
        }
        const parsedJson = JSON.parse(data.toString('utf8'));
        const envelope = ClientEnvelopeSchema.parse(parsedJson);
        this.dispatch(session, envelope);
      } catch (err) {
        if (err instanceof RoomError) {
          this.sendError(ws, session.roomId ?? '', undefined, err.code, err.message);
        } else {
          this.sendError(
            ws,
            session.roomId ?? '',
            undefined,
            'VALIDATION_ERROR',
            err instanceof Error ? err.message : '消息格式错误',
          );
        }
      }
    });

    ws.on('close', () => {
      this.connections.delete(session);
      if (this.timer === undefined) return;
      if (session.roomId && session.memberId) {
        const events = this.manager.markDisconnected(session.roomId, session.memberId);
        for (const ev of events) {
          this.broadcast(session.roomId, ev);
        }
      }
    });
  }

  private requireAuth(session: ConnectionSession): { roomId: string; memberId: string } {
    if (!session.roomId || !session.memberId || !session.sessionToken || !this.storage.getSession(session.sessionToken)) {
      throw new RoomError('UNAUTHORIZED', '请先创建或加入房间');
    }
    return { roomId: session.roomId, memberId: session.memberId };
  }

  private dispatch(session: ConnectionSession, env: ReturnType<typeof ClientEnvelopeSchema.parse>): void {
    const { ws } = session;

    try {
      const entry = ['room.create', 'room.join', 'room.resume', 'room.import'].includes(env.type);
      if (entry && session.roomId) throw new RoomError('INVALID_STATE', '请先离开当前房间');
      if (!entry && env.roomId && env.roomId !== session.roomId) {
        throw new RoomError('FORBIDDEN', '请求房间与当前会话不一致');
      }
      switch (env.type) {
        case 'room.import':
        case 'room.create': {
          if (!this.checkRateLimit(`create:${session.remoteIp}`, 20)) throw new RoomError('RATE_LIMITED', '创建房间过于频繁');
          const payload = RoomCreatePayloadSchema.parse(env.payload);
          const archive = env.type === 'room.import' ? parseArchive(env.payload.archive) : undefined;
          const created = this.manager.createRoom(payload, archive);
          session.roomId = created.room.roomId;
          session.memberId = created.member.memberId;
          session.sessionToken = created.sessionToken;
          this.sendRaw(ws, {
            protocolVersion: PROTOCOL_VERSION,
            type: 'room.joined',
            roomId: created.room.roomId,
            requestId: env.requestId,
            seq: created.room.seq,
            revision: created.room.round.revision,
            eventId: crypto.randomUUID(),
            payload: {
              ...this.snapshotPayload(created.room, created.member.memberId),
              sessionToken: created.sessionToken,
            },
          });
          return;
        }

        case 'room.join': {
          if (!this.checkRateLimit(`join:${session.remoteIp}`, 20)) {
            throw new RoomError('RATE_LIMITED', '加入尝试过于频繁，请稍后再试');
          }
          const payload = RoomJoinPayloadSchema.parse(env.payload);
          const joined = this.manager.joinRoom(payload);
          session.roomId = joined.room.roomId;
          session.memberId = joined.member.memberId;
          session.sessionToken = joined.sessionToken;
          this.sendRaw(ws, {
            protocolVersion: PROTOCOL_VERSION,
            type: 'room.joined',
            roomId: joined.room.roomId,
            requestId: env.requestId,
            seq: joined.room.seq,
            revision: joined.room.round.revision,
            eventId: crypto.randomUUID(),
            payload: {
              ...this.snapshotPayload(joined.room, joined.member.memberId),
              sessionToken: joined.sessionToken,
            },
          });
          this.broadcast(joined.room.roomId, joined.event);
          return;
        }

        case 'room.resume': {
          const payload = RoomResumePayloadSchema.parse(env.payload);
          const token = this.storage.getSession(payload.sessionToken);
          for (const previous of this.connections) {
            if (token && previous.roomId === token.roomId && previous.memberId === token.memberId) {
              this.detach(previous);
              previous.ws.close(4001, 'Session replaced');
              for (const ev of this.manager.markDisconnected(token.roomId, token.memberId)) {
                this.broadcast(token.roomId, ev);
              }
            }
          }
          const resumed = this.manager.resumeSession(payload.sessionToken, payload.lastAckSeq);
          session.roomId = resumed.room.roomId;
          session.memberId = resumed.member.memberId;
          session.sessionToken = payload.sessionToken;
          if (resumed.needsSnapshot) {
            this.sendRaw(ws, {
              protocolVersion: PROTOCOL_VERSION,
              type: 'room.snapshot',
              roomId: resumed.room.roomId,
              requestId: env.requestId,
              seq: resumed.room.seq,
              revision: resumed.room.round.revision,
              eventId: crypto.randomUUID(),
              payload: this.snapshotPayload(resumed.room, resumed.member.memberId),
            });
          } else {
            this.sendRaw(ws, {
              protocolVersion: PROTOCOL_VERSION,
              type: 'sync.events',
              roomId: resumed.room.roomId,
              requestId: env.requestId,
              seq: payload.lastAckSeq + resumed.events.length,
              revision: resumed.room.round.revision,
              eventId: crypto.randomUUID(),
              payload: { events: resumed.events },
            });
          }
          this.publish(resumed.room.roomId, { events: [...resumed.extraEvents, resumed.reconnectEvent] });
          return;
        }

        case 'sync.request': {
          const { roomId, memberId } = this.requireAuth(session);
          const { afterSeq } = z.object({ afterSeq: z.number().int().nonnegative().default(0) }).parse(env.payload);
          const room = this.manager.getRoom(roomId);
          const { events, needsSnapshot } = this.manager.getSyncEvents(room, afterSeq);
          this.reply(session, env.requestId, needsSnapshot ? 'room.snapshot' : 'sync.events', needsSnapshot
            ? this.snapshotPayload(room, memberId)
            : { events }, room.seq);
          return;
        }

        case 'room.leave': {
          const { roomId, memberId } = this.requireAuth(session);
          this.publish(roomId, this.manager.leaveRoom(roomId, memberId));
          return;
        }

        case 'room.start':
        case 'room.close': {
          const { roomId, memberId } = this.requireAuth(session);
          const event = env.type === 'room.start'
            ? this.manager.startRoom(roomId, memberId)
            : this.manager.closeRoom(roomId, memberId);
          this.broadcast(roomId, event);
          return;
        }

        case 'room.lock': {
          const { roomId, memberId } = this.requireAuth(session);
          const { locked } = z.object({ locked: z.boolean() }).parse(env.payload);
          this.broadcast(roomId, this.manager.lockRoom(roomId, memberId, locked));
          return;
        }

        case 'room.export': {
          const { roomId, memberId } = this.requireAuth(session);
          this.reply(session, env.requestId, 'room.archive', this.manager.exportRoom(roomId, memberId));
          return;
        }

        case 'ooc.send': {
          const { roomId, memberId } = this.requireAuth(session);
          const { content } = OocSendPayloadSchema.parse(env.payload);
          this.broadcast(roomId, this.manager.sendOocMessage(roomId, memberId, content));
          return;
        }

        case 'round.force_pass':
        case 'round.force_lock': {
          const { roomId, memberId } = this.requireAuth(session);
          if (env.type === 'round.force_pass') {
            const p = RoundForcePassPayloadSchema.parse(env.payload);
            this.publish(roomId, this.manager.forcePassMember(roomId, memberId, p.roundId, p.revision, p.targetMemberId));
          } else {
            const p = RoundRevisionPayloadSchema.parse(env.payload);
            this.publish(roomId, this.manager.forceLockRound(roomId, memberId, p.roundId, p.revision));
          }
          return;
        }

        case 'member.update': {
          const { roomId, memberId } = this.requireAuth(session);
          const payload = MemberUpdatePayloadSchema.parse(env.payload);
          const ev = this.manager.updateMember(roomId, memberId, payload);
          this.broadcast(roomId, ev);
          return;
        }

        case 'round.submit': {
          const { roomId, memberId } = this.requireAuth(session);
          const payload = RoundSubmitPayloadSchema.parse(env.payload);
          const res = this.manager.submitAction(roomId, memberId, payload.roundId, payload.revision, payload.content);
          for (const ev of res.events) this.broadcast(roomId, ev);
          if (res.assignedEvent) {
            this.sendToMember(roomId, res.assignedEvent.targetMemberId, res.assignedEvent.envelope);
          }
          this.reply(session, env.requestId, 'round.accepted', { roundId: payload.roundId });
          return;
        }

        case 'round.pass': {
          const { roomId, memberId } = this.requireAuth(session);
          const payload = RoundRevisionPayloadSchema.parse(env.payload);
          const res = this.manager.passTurn(roomId, memberId, payload.roundId, payload.revision);
          for (const ev of res.events) this.broadcast(roomId, ev);
          if (res.assignedEvent) {
            this.sendToMember(roomId, res.assignedEvent.targetMemberId, res.assignedEvent.envelope);
          }
          return;
        }

        case 'round.unready': {
          const { roomId, memberId } = this.requireAuth(session);
          const payload = RoundRevisionPayloadSchema.parse(env.payload);
          const ev = this.manager.unreadyAction(roomId, memberId, payload.roundId, payload.revision);
          this.broadcast(roomId, ev);
          return;
        }

        case 'generation.claim': {
          const { roomId, memberId } = this.requireAuth(session);
          const payload = GenerationClaimPayloadSchema.parse(env.payload);
          this.manager.heartbeatGeneration(roomId, memberId, payload.roundId, payload.generationId, payload.leaseToken);
          this.reply(session, env.requestId, 'generation.claimed', { generationId: payload.generationId });
          return;
        }

        case 'generation.heartbeat': {
          const { roomId, memberId } = this.requireAuth(session);
          const payload = GenerationClaimPayloadSchema.parse(env.payload);
          this.manager.heartbeatGeneration(roomId, memberId, payload.roundId, payload.generationId, payload.leaseToken);
          return;
        }

        case 'generation.result': {
          const { roomId, memberId } = this.requireAuth(session);
          const payload = GenerationResultPayloadSchema.parse(env.payload);
          const ev = this.manager.commitGenerationResult(roomId, memberId, payload);
          this.broadcast(roomId, ev);
          this.reply(session, env.requestId, 'generation.accepted', { generationId: payload.generationId });
          return;
        }

        case 'generation.fail':
        case 'generation.cancel': {
          const { roomId, memberId } = this.requireAuth(session);
          const payload = GenerationFailPayloadSchema.parse(env.payload);
          const ev = this.manager.failGeneration(roomId, memberId, payload.generationId, payload.reason, payload.leaseToken);
          this.broadcast(roomId, ev);
          return;
        }

        case 'round.retry': {
          const { roomId, memberId } = this.requireAuth(session);
          const res = this.manager.retryRound(roomId, memberId);
          for (const ev of res.events) this.broadcast(roomId, ev);
          if (res.assignedEvent) {
            this.sendToMember(roomId, res.assignedEvent.targetMemberId, res.assignedEvent.envelope);
          }
          return;
        }

        case 'round.reopen': {
          const { roomId, memberId } = this.requireAuth(session);
          const ev = this.manager.reopenRound(roomId, memberId);
          this.broadcast(roomId, ev);
          return;
        }

        case 'room.pause': {
          const { roomId, memberId } = this.requireAuth(session);
          const ev = this.manager.pauseRoom(roomId, memberId);
          this.broadcast(roomId, ev);
          return;
        }

        case 'room.prepare_generation_switch': {
          const { roomId, memberId } = this.requireAuth(session);
          this.broadcast(roomId, this.manager.prepareGenerationSwitch(roomId, memberId));
          return;
        }

        case 'room.resume_game': {
          const { roomId, memberId } = this.requireAuth(session);
          const ev = this.manager.resumeRoom(roomId, memberId);
          this.broadcast(roomId, ev);
          return;
        }

        case 'room.park': {
          const { roomId, memberId } = this.requireAuth(session);
          this.broadcast(roomId, this.manager.parkRoom(roomId, memberId));
          return;
        }

        case 'room.wake': {
          const { roomId, memberId } = this.requireAuth(session);
          this.publish(roomId, this.manager.wakeRoom(roomId, memberId));
          return;
        }

        case 'config.update': {
          const { roomId, memberId } = this.requireAuth(session);
          const payload = ConfigUpdatePayloadSchema.parse(env.payload);
          const ev = this.manager.updateConfig(roomId, memberId, payload);
          this.broadcast(roomId, ev);
          return;
        }

        case 'scene.create': {
          const { roomId, memberId } = this.requireAuth(session);
          const payload = SceneCreatePayloadSchema.parse(env.payload);
          const ev = this.manager.createScene(roomId, memberId, payload.name, payload.description);
          this.broadcast(roomId, ev);
          return;
        }

        case 'scene.move': {
          const { roomId, memberId } = this.requireAuth(session);
          const payload = SceneMovePayloadSchema.parse(env.payload);
          const ev = this.manager.moveMemberScene(roomId, memberId, payload.memberId, payload.targetSceneId);
          this.broadcast(roomId, ev);
          return;
        }

        case 'scene.request_move': {
          const { roomId, memberId } = this.requireAuth(session);
          const { targetSceneId } = SceneMovePayloadSchema.pick({ targetSceneId: true }).parse(env.payload);
          this.broadcast(roomId, this.manager.requestSceneMove(roomId, memberId, targetSceneId));
          return;
        }

        case 'scene.rename': {
          const { roomId, memberId } = this.requireAuth(session);
          const { sceneId, name } = SceneCreatePayloadSchema.pick({ name: true }).extend({ sceneId: z.string().min(1) }).parse(env.payload);
          this.broadcast(roomId, this.manager.renameScene(roomId, memberId, sceneId, name));
          return;
        }

        case 'scene.merge': {
          const { roomId, memberId } = this.requireAuth(session);
          const payload = SceneMergePayloadSchema.parse(env.payload);
          const ev = this.manager.mergeScenes(roomId, memberId, payload.sourceSceneId, payload.targetSceneId);
          this.broadcast(roomId, ev);
          return;
        }

        case 'room.kick': {
          const { roomId, memberId } = this.requireAuth(session);
          const targetId = String(env.payload.memberId ?? '');
          this.publish(roomId, this.manager.kickMember(roomId, memberId, targetId));
          return;
        }

        case 'room.transfer_host': {
          const { roomId, memberId } = this.requireAuth(session);
          const targetId = String(env.payload.memberId ?? '');
          const ev = this.manager.transferHost(roomId, memberId, targetId);
          this.broadcast(roomId, ev);
          return;
        }

        case 'room.rotate_invite': {
          const { roomId, memberId } = this.requireAuth(session);
          const inviteCode = this.manager.rotateInviteCode(roomId, memberId);
          this.sendRaw(ws, {
            protocolVersion: PROTOCOL_VERSION,
            type: 'room.invite_rotated',
            roomId,
            requestId: env.requestId,
            seq: 0,
            revision: 0,
            eventId: crypto.randomUUID(),
            payload: { inviteCode },
          });
          return;
        }

        default:
          throw new RoomError('VALIDATION_ERROR', `未知消息类型: ${env.type}`);
      }
    } catch (err) {
      if (err instanceof RoomError) {
        this.sendError(ws, session.roomId ?? env.roomId ?? '', env.requestId, err.code, err.message);
      } else {
        this.sendError(
          ws,
          session.roomId ?? env.roomId ?? '',
          env.requestId,
          'VALIDATION_ERROR',
          err instanceof Error ? err.message : '请求处理失败',
        );
      }
    }
  }

  async listen(): Promise<{ port: number; host: string }> {
    const port = this.options.port ?? 0;
    const host = this.options.host ?? '127.0.0.1';
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(port, host, () => {
        this.httpServer.off('error', reject);
        resolve();
      });
    });
    this.timer = setInterval(() => {
      try { this.tick(); } catch (error) { console.error('[stmp-room-server] timer failure', error); }
    }, 500);
    const addr = this.httpServer.address();
    if (addr && typeof addr === 'object') {
      return { port: addr.port, host: addr.address };
    }
    return { port, host };
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const connection of this.connections) connection.ws.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
    this.storage.close();
  }

  private reply(session: ConnectionSession, requestId: string, type: string, payload: unknown, seq = 0): void {
    this.sendRaw(session.ws, {
      protocolVersion: PROTOCOL_VERSION,
      type,
      roomId: session.roomId,
      requestId,
      seq,
      eventId: crypto.randomUUID(),
      revision: 0,
      payload,
    });
  }
}
