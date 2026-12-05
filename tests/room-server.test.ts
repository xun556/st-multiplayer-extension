import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION } from '@st-mp/protocol';
import { RoomServer } from '../packages/room-server/src/index.js';

interface TestClient {
  ws: WebSocket;
  messages: Array<Record<string, any>>;
  send: (type: string, payload?: Record<string, unknown>, roomId?: string) => void;
  waitFor: (predicate: (msg: Record<string, any>) => boolean, timeoutMs?: number) => Promise<Record<string, any>>;
}

async function connectClient(url: string): Promise<TestClient> {
  const ws = new WebSocket(url);
  const messages: Array<Record<string, any>> = [];
  const waiters: Array<(msg: Record<string, any>) => void> = [];

  ws.on('message', (data) => {
    const parsed = JSON.parse(data.toString('utf8'));
    messages.push(parsed);
    for (const w of waiters) w(parsed);
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  let reqId = 0;
  return {
    ws,
    messages,
    send(type, payload = {}, roomId) {
      reqId += 1;
      ws.send(
        JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          type,
          roomId,
          requestId: `test_${reqId}`,
          payload,
        }),
      );
    },
    waitFor(predicate, timeoutMs = 3000) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('waitFor timeout')), timeoutMs);
        const listener = (msg: Record<string, any>) => {
          if (predicate(msg)) {
            clearTimeout(timer);
            const idx = waiters.indexOf(listener);
            if (idx >= 0) waiters.splice(idx, 1);
            resolve(msg);
          }
        };
        waiters.push(listener);
      });
    },
  };
}

describe('ST Multiplayer RoomServer & Round State Machine', () => {
  let server: RoomServer;
  let wsUrl: string;
  const openClients: TestClient[] = [];

  beforeEach(async () => {
    server = new RoomServer({ port: 0, host: '127.0.0.1', dbPath: ':memory:' });
    const addr = await server.listen();
    wsUrl = `ws://${addr.host}:${addr.port}`;
  });

  afterEach(async () => {
    for (const c of openClients) {
      try {
        c.ws.close();
      } catch {
        // ignore
      }
    }
    openClients.length = 0;
    await server.close();
  });

  it('supports room create, join, round lock, single executor generation, and atomic turn commit', async () => {
    const host = await connectClient(wsUrl);
    const p2 = await connectClient(wsUrl);
    openClients.push(host, p2);

    host.send('room.create', {
      roomName: '酒馆测试房',
      displayName: '房主A',
      persona: { name: '艾琳', description: '法师' },
      api: { optIn: true },
    });
    const hostJoined = await host.waitFor((m) => m.type === 'room.joined');
    const inviteCode = hostJoined.payload.snapshot.inviteCode;
    const roomId = hostJoined.roomId;
    expect(inviteCode).toBeTruthy();

    // Lobby joins are eligible in the first real turn.
    p2.send('room.join', {
      inviteCode,
      displayName: '玩家B',
      persona: { name: '莱恩', description: '骑士' },
    });
    const p2Joined = await p2.waitFor((m) => m.type === 'room.joined');
    expect(p2Joined.payload.snapshot.members).toHaveLength(2);

    host.send('room.start', {}, roomId);
    const started = await host.waitFor((m) => m.type === 'round.changed' && m.payload.round.state === 'COLLECTING');
    const revision = started.payload.round.revision;
    host.send(
      'round.submit',
      {
        roundId: 1,
        revision,
        content: '我推开了酒馆的木门。',
      },
      roomId,
    );
    await host.waitFor((m) => m.payload.round?.actions[hostJoined.payload.memberId]?.status === 'submitted');
    expect(host.messages.some((m) => m.type === 'generation.assigned')).toBe(false);
    p2.send('round.pass', { roundId: 1, revision }, roomId);

    const assigned = await host.waitFor((m) => m.type === 'generation.assigned');
    expect(assigned.payload.combinedUserPrompt).toContain('【房主A / 艾琳】我推开了酒馆的木门。');

    // Non-executor P2 cannot submit generation result
    p2.send(
      'generation.result',
      {
        roundId: assigned.payload.roundId,
        revision: assigned.payload.revision,
        generationId: assigned.payload.generationId,
        leaseToken: assigned.payload.leaseToken,
        fencingToken: assigned.payload.fencingToken,
        rawText: '伪造的回复',
      },
      roomId,
    );
    const err = await p2.waitFor((m) => m.type === 'error');
    expect(err.payload.code).toBe('LEASE_EXPIRED');

    // Host submits valid generation result with MVU variable snapshot
    host.send(
      'generation.result',
      {
        roundId: assigned.payload.roundId,
        revision: assigned.payload.revision,
        generationId: assigned.payload.generationId,
        leaseToken: assigned.payload.leaseToken,
        fencingToken: assigned.payload.fencingToken,
        rawText: '酒馆内炉火正旺，老板娘抬头看向你们。',
        variables: {
          revision: assigned.payload.revision,
          roundId: 1,
          mvuMode: 'mvu',
          initialized: true,
          hash: createHash('sha256').update(JSON.stringify({ gold: 100 })).digest('hex'),
          data: { gold: 100 },
        },
      },
      roomId,
    );

    const committedHost = await host.waitFor((m) => m.type === 'turn.committed');
    const committedP2 = await p2.waitFor((m) => m.type === 'turn.committed');
    expect(committedHost.payload.nextRound.roundId).toBe(2);
    expect(committedHost.payload.nextRound.eligibleMemberIds).toHaveLength(2);
    expect(committedP2.payload.variables.data.gold).toBe(100);
  });

  it('prevents duplicate commits, supports round_robin API switching, and handles reconnect sync', async () => {
    const host = await connectClient(wsUrl);
    const p2 = await connectClient(wsUrl);
    openClients.push(host, p2);

    host.send('room.create', {
      roomName: '轮换测试房',
      displayName: '房主',
      persona: { name: 'Alice', description: '' },
      api: { optIn: true },
    });
    const hostJoined = await host.waitFor((m) => m.type === 'room.joined');
    const roomId = hostJoined.roomId;

    // Switch to round_robin before round 1 completes
    host.send('config.update', { apiMode: 'round_robin' }, roomId);
    await host.waitFor((m) => m.type === 'config.changed');

    p2.send('room.join', {
      inviteCode: hostJoined.payload.snapshot.inviteCode,
      displayName: 'P2',
      persona: { name: 'Bob', description: '' },
      api: { optIn: true },
    });
    const p2Joined = await p2.waitFor((m) => m.type === 'room.joined');
    const p2Token = p2Joined.payload.sessionToken;

    host.send('room.start', {}, roomId);
    const started = await host.waitFor((m) => m.type === 'round.changed' && m.payload.round.state === 'COLLECTING');
    const revision = started.payload.round.revision;
    host.send(
      'round.submit',
      { roundId: 1, revision, content: 'R1' },
      roomId,
    );
    p2.send('round.pass', { roundId: 1, revision }, roomId);
    const gen1 = await host.waitFor((m) => m.type === 'generation.assigned');
    host.send(
      'generation.result',
      {
        roundId: gen1.payload.roundId,
        revision: gen1.payload.revision,
        generationId: gen1.payload.generationId,
        leaseToken: gen1.payload.leaseToken,
        fencingToken: gen1.payload.fencingToken,
        rawText: 'R1 AI',
      },
      roomId,
    );
    const commit1 = await host.waitFor((m) => m.type === 'turn.committed');

    // Duplicate generation.result submission must be rejected
    host.send(
      'generation.result',
      {
        roundId: gen1.payload.roundId,
        revision: gen1.payload.revision,
        generationId: gen1.payload.generationId,
        leaseToken: gen1.payload.leaseToken,
        fencingToken: gen1.payload.fencingToken,
        rawText: 'R1 AI DUPLICATE',
      },
      roomId,
    );
    const dupErr = await host.waitFor((m) => m.type === 'error');
    expect(dupErr.payload.code).toBe('INVALID_STATE');

    // Round 2: both submit -> P2 should be assigned by round_robin
    const r2Rev = commit1.payload.nextRound.revision;
    host.send('round.submit', { roundId: 2, revision: r2Rev, content: 'Host R2' }, roomId);
    p2.send('round.submit', { roundId: 2, revision: r2Rev, content: 'P2 R2' }, roomId);

    const gen2 = await p2.waitFor((m) => m.type === 'generation.assigned');
    expect(gen2.payload.executorMemberId).toBe(p2Joined.payload.memberId);

    // P2 disconnects and reconnects via room.resume
    p2.ws.close();
    const p2Reconnected = await connectClient(wsUrl);
    openClients.push(p2Reconnected);
    p2Reconnected.send('room.resume', { sessionToken: p2Token, lastAckSeq: 0 });
    const snapMsg = await p2Reconnected.waitFor((m) => m.type === 'room.snapshot');
    expect(snapMsg.payload.snapshot.round.roundId).toBe(2);
    expect(snapMsg.payload.snapshot.round.state).toBe('FAILED');
  });

  it('runs 100 rounds across ten WebSocket clients with one commit and authoritative variables per round', async () => {
    const clientCount = 10;
    const clients = await Promise.all(Array.from({ length: clientCount }, () => connectClient(wsUrl)));
    openClients.push(...clients);
    const [host, ...guests] = clients;
    host.send('room.create', { displayName: 'Host', persona: { name: 'Host' }, api: { optIn: true } });
    const created = await host.waitFor((m) => m.type === 'room.joined');
    const { inviteCode } = created.payload.snapshot;
    host.send('room.start');
    expect((await host.waitFor((m) => m.type === 'error')).payload.code).toBe('INVALID_STATE');
    await Promise.all(guests.map(async (guest, index) => {
      guest.send('room.join', { inviteCode, displayName: `Player ${index}`, persona: { name: `Persona ${index}` }, api: { optIn: true } });
      await guest.waitFor((message) => message.type === 'room.joined');
    }));
    const extraClient = await connectClient(wsUrl);
    openClients.push(extraClient);
    extraClient.send('room.join', { inviteCode, displayName: 'Overflow', persona: { name: 'Overflow' } });
    expect((await extraClient.waitFor((message) => message.type === 'error')).payload.code).toBe('ROOM_FULL');
    host.send('config.update', { apiMode: 'round_robin', turnMode: 'ai_directed' });
    await host.waitFor((message) => message.type === 'config.changed');
    host.send('room.start');
    const started = await host.waitFor((message) => message.type === 'round.changed' && message.payload.round.state === 'COLLECTING');
    let revision = started.payload.round.revision;
    const { turnOrder } = server.manager.getRoom(created.roomId).config;
    expect(turnOrder).toHaveLength(clientCount);
    const nextTurnMemberIds = [...turnOrder].reverse();
    const durations: number[] = [];
    for (let roundId = 1; roundId <= 100; roundId += 1) {
      const start = performance.now();
      for (const [index, client] of clients.entries()) {
        client.send('round.submit', { roundId, revision, content: `行动 ${roundId}.${index}` });
      }
      const executorId = turnOrder[(roundId - 1) % clientCount];
      const expected = clients.find((client) => client.messages.some((message) =>
        message.type === 'room.joined' && message.payload.memberId === executorId,
      ))!;
      const assigned = await expected.waitFor((message) => message.type === 'generation.assigned' && message.payload.roundId === roundId);
      durations.push(performance.now() - start);
      expect(assigned.payload.entries).toHaveLength(clientCount);
      const { generationId, leaseToken, fencingToken, revision: leaseRevision } = assigned.payload;
      const data = { gold: 100 - roundId };
      expected.send('generation.result', { roundId, revision: leaseRevision, generationId, leaseToken, fencingToken,
        rawText: JSON.stringify({ publicContent: `回复 ${roundId}`, nextTurnMemberIds }),
        nextTurnMemberIds,
        variables: { roundId, revision: leaseRevision, mvuMode: 'mvu', hash: createHash('sha256').update(JSON.stringify(data)).digest('hex'), data },
      });
      const commits = await Promise.all(clients.map((client) => client.waitFor((message) => message.type === 'turn.committed' && message.payload.committedRoundId === roundId)));
      expect(new Set(commits.map((commit) => commit.eventId)).size).toBe(1);
      expect(commits.every((commit) => commit.payload.variables.data.gold === 100 - roundId)).toBe(true);
      expect(commits[0].payload.nextRound.eligibleMemberIds).toEqual(nextTurnMemberIds);
      revision = commits[0].payload.nextRound.revision;
    }
    const allAssignments = clients.flatMap((client) => client.messages.filter((message) => message.type === 'generation.assigned'));
    expect(allAssignments).toHaveLength(100);
    expect(clients.every((client) => client.messages.filter((message) => message.type === 'turn.committed').length === 100)).toBe(true);
    const last = host.messages.filter((message) => message.type === 'turn.committed').at(-1)!;
    host.send('sync.request', { afterSeq: last.seq - 3 });
    const replay = await host.waitFor((message) => message.type === 'sync.events');
    expect(replay.payload.events.map((event: any) => event.seq)).toEqual([last.seq - 2, last.seq - 1, last.seq]);
    expect(JSON.stringify(replay)).not.toContain('leaseToken');
    host.send('sync.request', { afterSeq: 0 });
    const snapshot = await host.waitFor((message) => message.type === 'room.snapshot');
    expect(snapshot.payload.snapshot.messages).toEqual([]);
    const history: Array<{ seq: number }> = [];
    const path = wsUrl.replace(/^ws:/, 'http:') + `/api/history/${created.roomId}`;
    while ((history.at(-1)?.seq ?? 0) < snapshot.payload.historyThroughSeq) {
      const response = await fetch(`${path}?after=${history.at(-1)?.seq ?? 0}&through=${snapshot.payload.historyThroughSeq}`, {
        headers: { Authorization: `Bearer ${created.payload.sessionToken}` },
      });
      expect(response.status).toBe(200);
      const page = (await response.json() as { messages: Array<{ seq: number }> }).messages;
      expect(page.length).toBeGreaterThan(0);
      expect(page.length).toBeLessThanOrEqual(32);
      history.push(...page);
    }
    expect(history.map((message) => message.seq)).toEqual(Array.from({ length: 200 }, (_, index) => index + 1));
    const p95 = durations.sort((a, b) => a - b)[94];
    console.log(`Ten-client local P95 from submit to assignment: ${p95.toFixed(1)} ms`);
    expect(p95).toBeLessThan(500);
  }, 15_000);

  it('recovers frozen actions after SQLite restart and rejects the old generation lease', async () => {
    const directory = mkdtempSync(join(process.cwd(), '.stmp-test-'));
    const dbPath = join(directory, 'room.db');
    let roomServer = new RoomServer({ dbPath });
    try {
      const { port } = await roomServer.listen();
      const host = await connectClient(`ws://127.0.0.1:${port}`);
      const guest = await connectClient(`ws://127.0.0.1:${port}`);
      host.send('room.create', { displayName: 'Host', persona: { name: 'Host' }, api: { optIn: true } });
      const created = await host.waitFor((m) => m.type === 'room.joined');
      guest.send('room.join', { displayName: 'Guest', persona: { name: 'Guest' }, inviteCode: created.payload.snapshot.inviteCode });
      await guest.waitFor((m) => m.type === 'room.joined');
      host.send('room.start');
      const started = await host.waitFor((m) => m.type === 'round.changed');
      const { roundId, revision } = started.payload.round;
      host.send('round.submit', { roundId, revision, content: 'Persisted action' });
      guest.send('round.pass', { roundId, revision });
      const assigned = await host.waitFor((m) => m.type === 'generation.assigned');
      await roomServer.close();
      roomServer = new RoomServer({ dbPath });
      const restarted = await roomServer.listen();
      const resumed = await connectClient(`ws://127.0.0.1:${restarted.port}`);
      resumed.send('room.resume', { sessionToken: created.payload.sessionToken, lastAckSeq: started.seq });
      const { payload } = await resumed.waitFor((m) => m.type === 'room.snapshot');
      expect(payload.snapshot.round.state).toBe('FAILED');
      expect(payload.snapshot.round.actions[created.payload.memberId].content).toBe('Persisted action');
      resumed.send('generation.result', { ...assigned.payload, rawText: 'Late result' });
      expect((await resumed.waitFor((m) => m.type === 'error')).payload.code).toBe('INVALID_STATE');
      resumed.send('round.retry');
      const next = await resumed.waitFor((m) => m.type === 'generation.assigned');
      expect(next.payload.combinedUserPrompt).toContain('Persisted action');
      expect(next.payload.generationId).not.toBe(assigned.payload.generationId);
    } finally {
      await roomServer.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps a parked room and the same member sessions across a restart', async () => {
    const directory = mkdtempSync(join(process.cwd(), '.stmp-test-'));
    const dbPath = join(directory, 'room.db');
    let roomServer = new RoomServer({ dbPath });
    try {
      const { port } = await roomServer.listen();
      const host = await connectClient(`ws://127.0.0.1:${port}`);
      const guest = await connectClient(`ws://127.0.0.1:${port}`);
      host.send('room.create', { displayName: 'Host', persona: { name: 'Host' }, api: { optIn: true } });
      const created = await host.waitFor((m) => m.type === 'room.joined');
      guest.send('room.join', { displayName: 'Guest', persona: { name: 'Guest' }, inviteCode: created.payload.snapshot.inviteCode });
      const joined = await guest.waitFor((m) => m.type === 'room.joined');
      host.send('room.start');
      const { payload: { round } } = await host.waitFor((m) => m.type === 'round.changed');
      host.send('round.submit', { roundId: round.roundId, revision: round.revision, content: 'Saved action' });
      await host.waitFor((m) => m.type === 'round.accepted');
      guest.send('room.park');
      expect((await guest.waitFor((m) => m.type === 'error')).payload.code).toBe('FORBIDDEN');
      host.send('room.park');
      const parked = await guest.waitFor((m) => m.type === 'room.parked');
      expect(parked.payload).toMatchObject({ parked: true, round: { state: 'PAUSED', deadlineAt: null } });
      expect(roomServer.storage.getSession(joined.payload.sessionToken)?.expiresAt).toBeGreaterThan(Date.now() + 29 * 86_400_000);
      host.ws.close();
      await guest.waitFor((m) => m.type === 'member.changed' && m.payload.action === 'disconnected');
      expect(roomServer.manager.getRoom(created.roomId).hostGraceDeadlineAt).toBeNull();

      await roomServer.close();
      roomServer = new RoomServer({ dbPath });
      const restarted = await roomServer.listen();
      const returningHost = await connectClient(`ws://127.0.0.1:${restarted.port}`);
      returningHost.send('room.resume', { sessionToken: created.payload.sessionToken });
      const restored = await returningHost.waitFor((m) => m.type === 'room.snapshot');
      expect(restored.roomId).toBe(created.roomId);
      expect(restored.payload.memberId).toBe(created.payload.memberId);
      expect(restored.payload.snapshot).toMatchObject({ parked: true, round: { state: 'PAUSED', roundId: round.roundId } });
      returningHost.send('room.wake');
      expect((await returningHost.waitFor((m) => m.type === 'error')).payload.code).toBe('INVALID_STATE');
      const returningGuest = await connectClient(`ws://127.0.0.1:${restarted.port}`);
      returningGuest.send('room.resume', { sessionToken: joined.payload.sessionToken });
      await returningGuest.waitFor((m) => m.type === 'room.snapshot');
      returningHost.send('room.wake');
      const reopened = await returningGuest.waitFor((m) => m.type === 'room.parked' && !m.payload.parked);
      expect(reopened.payload.round.actions[created.payload.memberId].content).toBe('Saved action');
      returningGuest.send('round.pass', { roundId: round.roundId, revision: reopened.payload.round.revision });
      const lease = await returningHost.waitFor((m) => m.type === 'generation.assigned');
      expect(lease.payload.combinedUserPrompt).toContain('Saved action');
    } finally {
      await roomServer.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('separates OOC and scene history, requires all scene outputs, and fences an expired lease', async () => {
    const host = await connectClient(wsUrl);
    const guest = await connectClient(wsUrl);
    openClients.push(host, guest);
    host.send('room.create', { displayName: 'Host', persona: { name: 'Host' }, api: { optIn: true } });
    const joined = await host.waitFor((m) => m.type === 'room.joined');
    guest.send('room.join', { displayName: 'Guest', persona: { name: 'Guest' }, inviteCode: joined.payload.snapshot.inviteCode });
    const participant = await guest.waitFor((m) => m.type === 'room.joined');
    const guestId = participant.payload.memberId;
    host.send('scene.create', { name: 'Docks' });
    const created = await host.waitFor((m) => m.type === 'scene.changed' && m.payload.action === 'created');
    const sceneId = created.payload.scene.sceneId;
    host.send('scene.move', { memberId: guestId, targetSceneId: sceneId });
    await host.waitFor((m) => m.type === 'scene.changed' && m.payload.action === 'moved');
    host.send('config.update', { turnMode: 'ai_directed', roundTimeoutSec: 60 });
    await host.waitFor((m) => m.type === 'config.changed');
    host.send('room.start');
    const started = await host.waitFor((m) => m.type === 'round.changed');
    expect(started.payload.round.deadlineAt).toBeGreaterThan(Date.now());
    const { roundId, revision } = started.payload.round;
    guest.send('ooc.send', { content: 'OOC-only' });
    await host.waitFor((m) => m.type === 'ooc.message');
    host.send('round.submit', { roundId, revision, content: 'Observe the inn' });
    await host.waitFor((m) => m.payload.round?.actions[joined.payload.memberId]?.status === 'submitted');
    host.send('round.unready', { roundId, revision });
    const withdrawn = await host.waitFor((m) => m.type === 'round.changed' && m.seq > started.seq && m.payload.round.actions[joined.payload.memberId].status === 'pending');
    expect(withdrawn.payload.round.actions[joined.payload.memberId].content).toBe('');
    host.send('round.force_lock', { roundId, revision });
    const lease = await host.waitFor((m) => m.type === 'generation.assigned');
    expect(lease.payload.combinedUserPrompt).not.toContain('OOC-only');
    expect(lease.payload.combinedUserPrompt).toContain(sceneId);
    host.send('generation.result', { ...lease.payload, rawText: JSON.stringify({ publicContent: 'Arrival', sceneOutputs: { scene_main: 'Inn' } }) });
    expect((await host.waitFor((m) => m.type === 'error')).payload.code).toBe('VALIDATION_ERROR');
    const room = server.manager.getRoom(joined.roomId);
    room.activeLease!.expiresAt = Date.now() - 1;
    await host.waitFor((m) => m.type === 'round.changed' && m.payload.round.state === 'FAILED');
    expect(room.messages).toHaveLength(0);
    host.send('round.retry');
    const retry = await host.waitFor((m) => m.type === 'generation.assigned' && m.payload.generationId !== lease.payload.generationId);
    host.send('generation.result', { ...retry.payload, rawText: JSON.stringify({ publicContent: 'Arrival', sceneOutputs: { scene_main: 'Inn', [sceneId]: 'Docks' }, nextTurnMemberIds: [guestId, 'invalid'] }) });
    const committed = await host.waitFor((m) => m.type === 'turn.committed');
    expect(committed.payload.assistantMessage.extra.sceneOutputs[sceneId]).toBe('Docks');
    expect(committed.payload.nextRound.eligibleMemberIds).toEqual([guestId]);
    expect(committed.payload.nextRound.deadlineAt).toBeGreaterThan(Date.now());
  });

  it('protects authenticated HTTP assets, exports a detached archive, and revokes members on leave', async () => {
    const host = await connectClient(wsUrl);
    const guest = await connectClient(wsUrl);
    const importer = await connectClient(wsUrl);
    openClients.push(host, guest, importer);
    host.send('room.create', { displayName: 'Host', persona: { name: 'Host' } });
    const created = await host.waitFor((m) => m.type === 'room.joined');
    const { roomId } = created;
    guest.send('room.join', { displayName: 'Guest', persona: { name: 'Guest' }, inviteCode: created.payload.snapshot.inviteCode });
    const participant = await guest.waitFor((m) => m.type === 'room.joined');
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
    const base = wsUrl.replace(/^ws:/, 'http:');
    const path = `${base}/api/assets/${roomId}`;
    const body = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+5kL0AAAAASUVORK5CYII=', 'base64');
    const upload = await fetch(path, { method: 'POST', headers: { ...auth(created.payload.sessionToken), 'Content-Type': 'image/png' }, body });
    expect(upload.status).toBe(201);
    const asset = await upload.json() as { url: string };
    expect((await fetch(base + asset.url)).status).toBe(401);
    const download = await fetch(base + asset.url, { headers: auth(participant.payload.sessionToken) });
    expect(download.status).toBe(200);
    expect(download.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await download.arrayBuffer())).toEqual(body);
    for (let sceneNumber = 2; sceneNumber <= 10; sceneNumber += 1) {
      const name = `Scene ${sceneNumber}`;
      host.send('scene.create', { name });
      await host.waitFor((m) => m.type === 'scene.changed' && m.payload.scene?.name === name);
    }
    const archivePath = `${base}/api/archives/${roomId}`;
    expect((await fetch(archivePath, { headers: auth(participant.payload.sessionToken) })).status).toBe(403);
    const archive = await (await fetch(archivePath, { headers: auth(created.payload.sessionToken) })).json();
    expect(JSON.stringify(archive)).not.toContain(created.payload.sessionToken);
    expect(JSON.stringify(archive)).not.toContain(created.payload.snapshot.inviteCode);
    importer.send('room.import', { displayName: 'Importer', persona: { name: 'Importer' }, archive });
    const imported = await importer.waitFor((m) => m.type === 'room.joined');
    expect(imported.roomId).not.toBe(roomId);
    expect(imported.payload.snapshot.members).toHaveLength(1);
    expect(imported.payload.snapshot.scenes).toHaveLength(10);
    const viaHttp = await fetch(`${base}/api/archives/import`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'HTTP importer', persona: { name: 'HTTP importer' }, archive }),
    });
    expect(viaHttp.status).toBe(201);
    guest.send('room.leave');
    await host.waitFor((m) => m.type === 'member.changed' && m.payload.action === 'left');
    expect((await fetch(base + asset.url, { headers: auth(participant.payload.sessionToken) })).status).toBe(401);
    host.send('room.close');
    await host.waitFor((m) => m.type === 'round.changed' && m.payload.round.state === 'CLOSED');
    expect((await fetch(archivePath, { headers: auth(created.payload.sessionToken) })).status).toBe(401);
  });

  it.each(['room.leave', 'room.kick'])('advances when the last pending player is removed via %s', async (command) => {
    const [host, ready, pending] = await Promise.all(Array.from({ length: 3 }, () => connectClient(wsUrl)));
    openClients.push(host, ready, pending);
    host.send('room.create', { displayName: 'Host', persona: { name: 'Host' }, api: { optIn: true } });
    const created = await host.waitFor((m) => m.type === 'room.joined');
    const { inviteCode } = created.payload.snapshot;
    ready.send('room.join', { displayName: 'Ready', persona: { name: 'Ready' }, inviteCode });
    pending.send('room.join', { displayName: 'Pending', persona: { name: 'Pending' }, inviteCode });
    await ready.waitFor((m) => m.type === 'room.joined');
    const removed = await pending.waitFor((m) => m.type === 'room.joined');
    host.send('room.start');
    const { payload: { round } } = await host.waitFor((m) => m.type === 'round.changed' && m.payload.round.state === 'COLLECTING');
    const action = { roundId: round.roundId, revision: round.revision, content: 'Test action' };
    for (const player of [host, ready]) {
      player.send('round.submit', action);
      await player.waitFor((m) => m.type === 'round.accepted');
    }
    if (command === 'room.leave') pending.send(command);
    else host.send(command, { memberId: removed.payload.memberId });

    const departed = await pending.waitFor((m) => m.type === 'member.changed' && m.payload.memberId === removed.payload.memberId);
    const generating = await ready.waitFor((m) => m.type === 'round.changed' && m.payload.round.state === 'GENERATING');
    const lease = await host.waitFor((m) => m.type === 'generation.assigned');
    expect(generating.seq).toBe(departed.seq + 1);
    expect(lease.payload.entries).toHaveLength(2);
    expect(lease.payload.generationId).toBe(generating.payload.round.generationId);
    expect(pending.messages.some((m) => m.seq === generating.seq)).toBe(false);
  });

  it('reopens participation when the sole player selected by the AI leaves', () => {
    const manager = server.manager;
    const { room, member: host } = manager.createRoom({ roomName: 'Directed room', displayName: 'Host', persona: { name: 'Host', description: '' }, api: { optIn: true } });
    const { member: peer } = manager.joinRoom({ inviteCode: room.inviteCode, displayName: 'Peer', persona: { name: 'Peer', description: '' } });
    const { member: selected } = manager.joinRoom({ inviteCode: room.inviteCode, displayName: 'Selected', persona: { name: 'Selected', description: '' } });
    manager.updateConfig(room.roomId, host.memberId, { turnMode: 'ai_directed' });
    manager.startRoom(room.roomId, host.memberId);
    const { roundId, revision } = room.round;
    manager.submitAction(room.roomId, host.memberId, roundId, revision, 'Action');
    manager.passTurn(room.roomId, peer.memberId, roundId, revision);
    const { assignedEvent } = manager.passTurn(room.roomId, selected.memberId, roundId, revision);
    const task = assignedEvent!.envelope.payload as { roundId: number; revision: number; generationId: string; fencingToken: number; leaseToken: string };
    manager.commitGenerationResult(room.roomId, host.memberId, { ...task, rawText: JSON.stringify({ publicContent: 'Next', nextTurnMemberIds: [selected.memberId] }) });
    expect(room.round.eligibleMemberIds).toEqual([selected.memberId]);
    const outcome = manager.leaveRoom(room.roomId, selected.memberId);
    expect(outcome.assignedEvent).toBeUndefined();
    expect(room.round.state).toBe('COLLECTING');
    expect(room.round.eligibleMemberIds).toEqual([host.memberId, peer.memberId]);
    expect(Object.values(room.round.actions).map((action) => action.status)).toEqual(['pending', 'pending']);
  });

  it('shares the current story bundle with members and starts after guest verification', async () => {
    const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const contextHashes = { card: hash('card'), lore: hash('lore'), regex: hash('regex'), preset: hash({ format: 'openai', preset: {} }) };
    const contextHash = hash(contextHashes);
    const host = await connectClient(wsUrl);
    const guest = await connectClient(wsUrl);
    openClients.push(host, guest);
    host.send('room.create', { displayName: 'Host', persona: { name: 'Host' }, api: { optIn: true, contextHash } });
    const { roomId, payload: created } = await host.waitFor((message) => message.type === 'room.joined');
    guest.send('room.join', { displayName: 'Guest', persona: { name: 'Guest' }, inviteCode: created.snapshot.inviteCode });
    const { payload: joined } = await guest.waitFor((message) => message.type === 'room.joined');
    const url = `${wsUrl.replace(/^ws:/, 'http:')}/api/story/${roomId}`;
    const hostHeaders = { Authorization: `Bearer ${created.sessionToken}`, 'Content-Type': 'application/json' };
    const guestHeaders = { Authorization: `Bearer ${joined.sessionToken}`, 'Content-Type': 'application/json' };
    const bundle = {
      formatVersion: 1,
      storyConfig: { characterName: 'Fixture', contextHash, contextHashes, mvuMode: 'none' },
      card: { name: 'Fixture' }, book: null, regex: [], preset: { proxy_password: 'fixture-private-field' },
    };
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: guestHeaders })).status).toBe(404);
    const post = (data: unknown, headers = hostHeaders) => fetch(url, { method: 'POST', headers, body: JSON.stringify(data) });
    expect((await post(bundle, guestHeaders)).status).toBe(403);
    expect((await post({ ...bundle, storyConfig: { ...bundle.storyConfig, contextHash: hash('bad') } })).status).toBe(400);
    expect((await post(bundle)).status).toBe(201);
    const published = await guest.waitFor((message) => message.type === 'config.changed' && message.payload.config.storyBundleHash);
    const bundleHash = published.payload.config.storyBundleHash;
    const received = await (await fetch(url, { headers: guestHeaders })).json() as { preset: unknown };
    expect(received.preset).toEqual({});
    expect(hash(received)).toBe(bundleHash);
    host.send('room.start');
    expect((await host.waitFor((message) => message.type === 'error')).payload.message).toContain('Guest');
    guest.send('member.update', { storyBundleHash: hash('stale') });
    expect((await guest.waitFor((message) => message.type === 'error')).payload.code).toBe('STALE_REVISION');
    guest.send('member.update', { storyBundleHash: bundleHash });
    await host.waitFor((message) => message.type === 'member.changed' && message.payload.member?.storyBundleHash === bundleHash);
    host.send('room.start');
    const started = await guest.waitFor((message) => message.type === 'round.changed' && message.payload.round.state === 'COLLECTING');
    expect((await post(bundle)).status).toBe(409);

    guest.send('room.prepare_generation_switch');
    await guest.waitFor((message) => message.type === 'error' && message.payload.code === 'FORBIDDEN');
    host.send('round.submit', { roundId: 1, revision: started.payload.round.revision, content: '保留本轮行动' });
    await host.waitFor((message) => message.payload.round?.actions[created.memberId]?.status === 'submitted');
    host.send('room.prepare_generation_switch');
    const paused = await guest.waitFor((message) => message.payload.round?.state === 'PAUSED');
    expect(paused.payload.round.actions[created.memberId].content).toBe('保留本轮行动');

    const preset = { temp_openai: 0.4 };
    const updatedHashes = { ...contextHashes, preset: hash({ format: 'openai', preset }) };
    const updatedBundle = {
      ...bundle, preset,
      storyConfig: { ...bundle.storyConfig, contextHashes: updatedHashes, contextHash: hash(updatedHashes) },
    };
    expect((await post({ ...updatedBundle, preset: { temp_openai: 0.1 } })).status).toBe(400);
    expect((await post(updatedBundle)).status).toBe(201);
    await guest.waitFor((message) => message.type === 'config.changed' && message.payload.config.storyBundleHash !== bundleHash);
    expect((await (await fetch(url, { headers: guestHeaders })).json()).preset).toEqual(preset);

    guest.send('member.update', { api: { optIn: true, contextHash: updatedBundle.storyConfig.contextHash } });
    await host.waitFor((message) => message.type === 'member.changed' && message.payload.member?.memberId === joined.memberId && message.payload.member.api.optIn);
    host.send('config.update', { apiMode: 'assigned', assignedExecutorId: joined.memberId });
    await guest.waitFor((message) => message.type === 'config.changed' && message.payload.config.apiMode === 'assigned');
    host.send('room.resume_game');
    const resumed = await guest.waitFor((message) => message.type === 'round.changed' && message.payload.round.state === 'COLLECTING' &&
      message.payload.round.revision > paused.payload.round.revision);
    guest.send('round.pass', { roundId: 1, revision: resumed.payload.round.revision });
    const assigned = await guest.waitFor((message) => message.type === 'generation.assigned');
    expect(assigned.payload.combinedUserPrompt).toContain('保留本轮行动');
    expect(assigned.payload.config.storyConfig.contextHash).toBe(updatedBundle.storyConfig.contextHash);
    expect((await post(bundle)).status).toBe(409);
    host.send('room.prepare_generation_switch');
    const scheduled = await guest.waitFor((message) => message.payload.round?.pauseAfterGeneration);
    expect(scheduled.payload.round.generationId).toBe(assigned.payload.generationId);
    const { roundId, revision, generationId, leaseToken, fencingToken } = assigned.payload;
    guest.send('generation.result', { roundId, revision, generationId, leaseToken, fencingToken, rawText: '本轮剧情已生成。' });
    const committed = await guest.waitFor((message) => message.type === 'turn.committed');
    expect(committed.payload.nextRound).toMatchObject({ roundId: 2, state: 'PAUSED' });

    host.send('config.update', { storyConfig: { ...bundle.storyConfig, contextHash: hash('different') } });
    await guest.waitFor((message) => message.type === 'config.changed' && !message.payload.config.storyBundleHash);
    expect((await fetch(url, { headers: guestHeaders })).status).toBe(404);
  });

  it('broadcasts host grace and recovery in sequence and closes on an expired grace period', async () => {
    const host = await connectClient(wsUrl);
    const guest = await connectClient(wsUrl);
    openClients.push(host, guest);
    host.send('room.create', { displayName: 'Host', persona: { name: 'Host' }, api: { optIn: true } });
    const created = await host.waitFor((m) => m.type === 'room.joined');
    guest.send('room.join', { displayName: 'Guest', persona: { name: 'Guest' }, inviteCode: created.payload.snapshot.inviteCode });
    await guest.waitFor((m) => m.type === 'room.joined');
    host.send('room.start');
    const started = await guest.waitFor((m) => m.type === 'round.changed');
    host.ws.close();
    const warning = await guest.waitFor((m) => m.type === 'host.disconnect_warning' && m.payload.active);
    expect(warning.payload.graceDeadlineAt).toBeGreaterThan(Date.now());
    const returning = await connectClient(wsUrl);
    openClients.push(returning);
    returning.send('room.resume', { sessionToken: created.payload.sessionToken, lastAckSeq: started.seq });
    const replay = await returning.waitFor((m) => m.type === 'sync.events');
    expect(replay.seq).toBe(warning.seq);
    const recovered = await guest.waitFor((m) => m.type === 'host.disconnect_warning' && !m.payload.active);
    expect(guest.messages.find((m) => m.seq === recovered.seq - 1)?.payload.round.state).toBe('COLLECTING');
    returning.ws.close();
    await guest.waitFor((m) => m.type === 'host.disconnect_warning' && m.seq > recovered.seq);
    server.manager.getRoom(created.roomId).hostGraceDeadlineAt = Date.now() - 1;
    await guest.waitFor((m) => m.type === 'round.changed' && m.payload.round.state === 'CLOSED');
    expect(server.storage.getSession(created.payload.sessionToken)).toBeNull();
  });

  it.each([
    { layout: [3, 3] },
    { layout: [2, 2, 2] },
    { layout: Array<number>(10).fill(1) },
  ])('preserves scene histories for layout $layout after merge', ({ layout }) => {
    const manager = server.manager;
    const { room, member: host } = manager.createRoom({ roomName: 'Scene layout', displayName: 'Host', persona: { name: 'Host', description: '' }, api: { optIn: true } });
    const playerCount = layout.reduce((total, size) => total + size, 0);
    for (let index = 1; index < playerCount; index += 1) {
      manager.joinRoom({ inviteCode: room.inviteCode, displayName: `Player ${index}`, persona: { name: `Player ${index}`, description: '' } });
    }
    const members = [...room.members.keys()];
    const sceneIds = ['scene_main'];
    let offset = layout[0];
    layout.slice(1).forEach((size, index) => {
      const created = manager.createScene(room.roomId, host.memberId, `Scene ${index + 2}`);
      const sceneId = (created.payload as { scene: { sceneId: string } }).scene.sceneId;
      sceneIds.push(sceneId);
      for (const memberId of members.slice(offset, offset + size)) manager.moveMemberScene(room.roomId, host.memberId, memberId, sceneId);
      offset += size;
    });
    manager.startRoom(room.roomId, host.memberId);
    const revision = room.round.revision;
    const results = members.map((memberId) => manager.submitAction(room.roomId, memberId, 1, revision, `Action for ${memberId}`));
    expect(results.filter((result) => result.assignedEvent)).toHaveLength(1);
    const task = results.at(-1)!.assignedEvent!.envelope.payload as {
      roundId: number; revision: number; generationId: string; fencingToken: number; leaseToken: string;
      entries: Array<{ memberId: string; sceneId: string }>;
    };
    expect(sceneIds.map((sceneId) => task.entries.filter((entry) => entry.sceneId === sceneId).length)).toEqual(layout);
    const sceneOutputs = Object.fromEntries(sceneIds.map((sceneId) => [sceneId, `Reply for ${sceneId}`]));
    manager.commitGenerationResult(room.roomId, host.memberId, { ...task, rawText: JSON.stringify({ publicContent: 'Public', sceneOutputs }) });
    manager.mergeScenes(room.roomId, host.memberId, sceneIds[1], sceneIds[0]);
    expect(room.mergedScenes).toEqual([expect.objectContaining({ sceneId: sceneIds[1], mergedInto: sceneIds[0] })]);
    expect(room.messages[1].extra?.sceneOutputs).toEqual(sceneOutputs);
    expect(room.messages[1].extra?.memberScenes).toEqual(Object.fromEntries(task.entries.map((entry) => [entry.memberId, entry.sceneId])));
  });
});
