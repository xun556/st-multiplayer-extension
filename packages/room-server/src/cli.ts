import { RoomServer } from './server.js';

const port = Number(process.env.STMP_PORT ?? 8787);
const host = process.env.STMP_HOST ?? '127.0.0.1';
const dbPath = process.env.STMP_DB_PATH ?? './data/stmp.db';
const allowedOrigins = process.env.STMP_ALLOWED_ORIGINS
  ? process.env.STMP_ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
  : undefined;
const closedRetentionDays = Number(process.env.STMP_CLOSED_RETENTION_DAYS ?? 0);
if (!Number.isSafeInteger(closedRetentionDays) || closedRetentionDays < 0) {
  throw new Error('STMP_CLOSED_RETENTION_DAYS must be a non-negative integer');
}

const server = new RoomServer({ port, host, dbPath, allowedOrigins, closedRetentionDays });

const { host: boundHost, port: boundPort } = await server.listen();
const address = boundHost.includes(':') ? `[${boundHost}]` : boundHost;
console.log(`[stmp-room-server] listening on ws://${address}:${boundPort}`);
console.log(`[stmp-room-server] health check: http://${address}:${boundPort}/health`);

const stop = async () => {
  await server.close();
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
