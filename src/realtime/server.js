// WebSocket endpoint:  ws://host/v1/realtime?token=<realtime token>&lastSeenId=<n>
//
// Server -> client messages (JSON):
//   { type: 'notification', item }              a new or replayed inbox item
//   { type: 'replay_complete', count, truncated }
//
// Lifecycle of a connection:
//   1. verify the token during the HTTP upgrade (reject with 401 before any
//      WebSocket exists)
//   2. subscribe to the user's Pub/Sub channel (hub.addSocket)
//   3. replay inbox items newer than lastSeenId, oldest first
//   4. flush live events that arrived during the replay, skipping duplicates
//   5. heartbeat: ping every WS_HEARTBEAT_MS; no pong by the next round means
//      the connection is dead (phone lost signal, laptop closed) -> terminate

import { WebSocketServer } from 'ws';
import { verifyRealtimeToken } from './token.js';
import { addSocket, removeSocket, sendSafely, closeHub } from './hub.js';
import { listInboxSince } from '../db/inbox.js';
import { config } from '../utils/config.js';
import { logger } from '../utils/logger.js';

export const REALTIME_PATH = '/v1/realtime';

/**
 * One heartbeat round. A socket that didn't answer the previous ping is
 * terminated; the rest are marked "waiting" and pinged. (Browsers answer
 * pings automatically, so no client code is needed.) Exported for tests.
 */
export function heartbeatSweep(clients) {
  let terminated = 0;
  for (const ws of clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      terminated++;
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
  return terminated;
}

export function attachRealtime(app) {
  const wss = new WebSocketServer({ noServer: true });

  // We handle the HTTP upgrade ourselves so auth happens BEFORE a WebSocket
  // is created; a bad token costs us nothing but a 401.
  app.server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== REALTIME_PATH) {
      socket.destroy();
      return;
    }
    const claims = verifyRealtimeToken(url.searchParams.get('token'));
    if (!claims) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const lastSeenId = Number.parseInt(url.searchParams.get('lastSeenId') ?? '', 10);
    wss.handleUpgrade(req, socket, head, (ws) => {
      onConnection(ws, claims, Number.isFinite(lastSeenId) && lastSeenId >= 0 ? lastSeenId : null);
    });
  });

  const heartbeat = setInterval(() => {
    const dead = heartbeatSweep(wss.clients);
    if (dead > 0) logger.info({ dead }, 'Terminated dead WebSocket connections');
  }, config.WS_HEARTBEAT_MS);
  heartbeat.unref();

  app.addHook('onClose', async () => {
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.close(1001, 'Server shutting down'); // client reconnects elsewhere
    wss.close();
    await closeHub();
  });

  return wss;
}

async function onConnection(ws, claims, lastSeenId) {
  const userId = claims.uid;
  ws.userId = userId;
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  // Hold live events while we replay, so the client gets everything in order.
  ws.replaying = true;
  ws.pendingEvents = [];
  ws.on('close', () => removeSocket(userId, ws));
  ws.on('error', (err) => logger.warn({ err: err.message, userId }, 'WebSocket error'));

  try {
    // Subscribe FIRST, then read the inbox. An item is always written to the
    // table before it's published, so anything published after we subscribe
    // arrives live, and anything earlier is already in the table: no gap.
    await addSocket(userId, ws);

    let lastSent = lastSeenId ?? 0;
    if (lastSeenId !== null) {
      const missed = await listInboxSince(userId, lastSeenId, config.WS_REPLAY_LIMIT);
      for (const item of missed) {
        if (!sendSafely(ws, { type: 'notification', item })) return; // too slow / gone
        lastSent = item.id;
      }
      // More than the cap missed: the client should page the rest over HTTP.
      sendSafely(ws, {
        type: 'replay_complete',
        count: missed.length,
        truncated: missed.length === config.WS_REPLAY_LIMIT,
      });
    }

    // Flush live events that arrived during the replay, minus duplicates.
    ws.replaying = false;
    for (const event of ws.pendingEvents) {
      if (event.item?.id > lastSent || lastSeenId === null) sendSafely(ws, event);
    }
    ws.pendingEvents = [];
  } catch (err) {
    logger.error({ err: err.message, userId }, 'WebSocket setup failed');
    ws.close(1011, 'Internal error'); // client retries
  }
}
