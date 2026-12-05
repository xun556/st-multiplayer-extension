import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };

export interface PersistedRoomRow {
  room_id: string;
  name: string;
  invite_code: string;
  password_hash: string | null;
  locked: number;
  host_member_id: string;
  seq: number;
  state_json: string;
  updated_at: number;
}

export class RoomStorage {
  private db: DatabaseSyncType;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.init();
  }

  private init(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS rooms (
        room_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        invite_code TEXT UNIQUE NOT NULL,
        password_hash TEXT,
        locked INTEGER NOT NULL DEFAULT 0,
        host_member_id TEXT NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0,
        state_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS room_events (
        room_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_id TEXT NOT NULL,
        type TEXT NOT NULL,
        revision INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (room_id, seq)
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_token TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS room_assets (
        room_id TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        data BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (room_id, asset_id)
      );
    `);
  }

  saveRoomSnapshot(row: PersistedRoomRow): void {
    const stmt = this.db.prepare(`
      INSERT INTO rooms (room_id, name, invite_code, password_hash, locked, host_member_id, seq, state_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(room_id) DO UPDATE SET
        name = excluded.name,
        invite_code = excluded.invite_code,
        password_hash = excluded.password_hash,
        locked = excluded.locked,
        host_member_id = excluded.host_member_id,
        seq = excluded.seq,
        state_json = excluded.state_json,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      row.room_id,
      row.name,
      row.invite_code,
      row.password_hash,
      row.locked,
      row.host_member_id,
      row.seq,
      row.state_json,
      row.updated_at,
    );
  }

  transaction<T>(write: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = write();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  appendEvent(roomId: string, seq: number, eventId: string, type: string, revision: number, payload: unknown): void {
    const stmt = this.db.prepare(`
      INSERT INTO room_events (room_id, seq, event_id, type, revision, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(roomId, seq, eventId, type, revision, JSON.stringify(payload), Date.now());
  }

  getEventsAfter(roomId: string, afterSeq: number, limit = 500): Array<{
    seq: number;
    eventId: string;
    type: string;
    revision: number;
    payload: unknown;
  }> {
    const stmt = this.db.prepare(`
      WITH batch AS (
        SELECT seq, event_id, type, revision, payload_json
        FROM room_events WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?
      ), bounded AS (
        SELECT *, SUM(length(CAST(payload_json AS BLOB))) OVER (ORDER BY seq) AS bytes FROM batch
      )
      SELECT seq, event_id, type, revision, payload_json FROM bounded WHERE bytes <= 786432 ORDER BY seq ASC
    `);
    const rows = stmt.all(roomId, afterSeq, limit) as Array<{
      seq: number;
      event_id: string;
      type: string;
      revision: number;
      payload_json: string;
    }>;
    return rows.map((r) => ({
      seq: r.seq,
      eventId: r.event_id,
      type: r.type,
      revision: r.revision,
      payload: JSON.parse(r.payload_json),
    }));
  }

  saveSession(sessionToken: string, roomId: string, memberId: string, expiresAt: number): void {
    const stmt = this.db.prepare(`
      INSERT INTO sessions (session_token, room_id, member_id, expires_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(session_token) DO UPDATE SET
        room_id = excluded.room_id,
        member_id = excluded.member_id,
        expires_at = excluded.expires_at
    `);
    stmt.run(sessionToken, roomId, memberId, expiresAt);
  }

  getSession(sessionToken: string): { roomId: string; memberId: string; expiresAt: number } | null {
    const stmt = this.db.prepare(`
      SELECT room_id, member_id, expires_at FROM sessions WHERE session_token = ?
    `);
    const row = stmt.get(sessionToken) as { room_id: string; member_id: string; expires_at: number } | undefined;
    if (!row) return null;
    if (row.expires_at < Date.now()) {
      this.db.prepare('DELETE FROM sessions WHERE session_token = ?').run(sessionToken);
      return null;
    }
    return { roomId: row.room_id, memberId: row.member_id, expiresAt: row.expires_at };
  }

  extendRoomSessions(roomId: string, now: number, expiresAt: number): void {
    this.db.prepare('UPDATE sessions SET expires_at = MAX(expires_at, ?) WHERE room_id = ? AND expires_at >= ?')
      .run(expiresAt, roomId, now);
  }

  revokeSessions(roomId: string, memberId?: string): void {
    if (memberId) {
      this.db.prepare('DELETE FROM sessions WHERE room_id = ? AND member_id = ?').run(roomId, memberId);
    } else {
      this.db.prepare('DELETE FROM sessions WHERE room_id = ?').run(roomId);
    }
  }

  loadAllRooms(): PersistedRoomRow[] {
    return this.db.prepare('SELECT * FROM rooms').all() as unknown as PersistedRoomRow[];
  }

  deleteClosedRooms(before: number): string[] {
    const rows = this.db.prepare(`
      SELECT room_id FROM rooms WHERE updated_at < ? AND json_extract(state_json, '$.round.state') = 'CLOSED'
    `).all(before) as Array<{ room_id: string }>;
    if (rows.length === 0) return [];
    this.transaction(() => {
      for (const { room_id } of rows) {
        this.revokeSessions(room_id);
        this.db.prepare('DELETE FROM room_assets WHERE room_id = ?').run(room_id);
        this.db.prepare('DELETE FROM room_events WHERE room_id = ?').run(room_id);
        this.db.prepare('DELETE FROM rooms WHERE room_id = ?').run(room_id);
      }
    });
    return rows.map((row) => row.room_id);
  }

  saveAsset(roomId: string, assetId: string, mimeType: string, sha256: string, data: Buffer): void {
    const stmt = this.db.prepare(`
      INSERT INTO room_assets (room_id, asset_id, mime_type, byte_length, sha256, data, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(room_id, asset_id) DO UPDATE SET
        mime_type = excluded.mime_type,
        byte_length = excluded.byte_length,
        sha256 = excluded.sha256,
        data = excluded.data,
        created_at = excluded.created_at
    `);
    stmt.run(roomId, assetId, mimeType, data.byteLength, sha256, data, Date.now());
  }

  getAsset(roomId: string, assetId: string): { mimeType: string; sha256: string; data: Uint8Array } | null {
    const stmt = this.db.prepare(`
      SELECT mime_type, sha256, data FROM room_assets WHERE room_id = ? AND asset_id = ?
    `);
    const row = stmt.get(roomId, assetId) as { mime_type: string; sha256: string; data: Uint8Array } | undefined;
    if (!row) return null;
    return { mimeType: row.mime_type, sha256: row.sha256, data: row.data };
  }

  saveStoryBundle(roomId: string, sha256: string, data: Buffer): void {
    this.saveAsset(roomId, 'story-bundle', 'application/json; charset=utf-8', sha256, data);
  }

  getStoryBundle(roomId: string) {
    return this.getAsset(roomId, 'story-bundle');
  }

  countAssets(roomId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM room_assets WHERE room_id = ? AND asset_id <> 'story-bundle'").get(roomId) as { count: number };
    return row.count;
  }

  close(): void {
    this.db.close();
  }
}
