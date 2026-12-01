// The real-time hub: which users have open sockets on THIS process, and how
// an in-app event reaches them.
//
// THE MULTI-INSTANCE PROBLEM
// A WebSocket is a connection to ONE process. With 2+ API instances, user
// Asha may be connected to instance A while her message is processed on
// instance B (or in a separate worker). B has no socket for her, so a
// "send to local sockets" design silently drops the message.
//
// THE FIX: Redis Pub/Sub
// Whoever processes the message PUBLISHES it on Redis channel
// "<prefix>:user:<userId>". Every instance SUBSCRIBES to the channels of the
// users connected to it, and pushes what arrives to those sockets. Per-user
// channels mean Redis only sends an instance messages for its own users,
// instead of every instance receiving (and discarding) every message.
//
// Pub/Sub is fire-and-forget: if nobody is subscribed, or a socket drops,
// the event is gone. That's fine because the inbox TABLE is the source of
// truth; a reconnecting client replays what it missed from Postgres.

import { Redis } from 'ioredis';
import WebSocket from 'ws';
import { config } from '../utils/config.js';
import { redis } from '../cache/redis.js';
import { logger } from '../utils/logger.js';

const socketsByUser = new Map(); // userId -> Set<WebSocket>
const channelFor = (userId) => `${config.QUEUE_PREFIX}:user:${userId}`;
const userFromChannel = (channel) => channel.slice(channel.lastIndexOf(':') + 1);

// A connection in subscribe mode can't run normal commands, so Pub/Sub gets
// its own Redis connection, created only when first needed.
let subscriber = null;
function getSubscriber() {
  if (!subscriber) {
    subscriber = new Redis(config.REDIS_URL);
    subscriber.on('error', (err) => logger.error({ err: err.message }, 'Redis subscriber error'));
    subscriber.on('message', (channel, message) => {
      deliverLocal(userFromChannel(channel), JSON.parse(message));
    });
  }
  return subscriber;
}

// Called by the in-app delivery worker (any process) with an event for a user.
export async function publishToUser(userId, event) {
  if (config.REALTIME_PUBSUB) {
    await redis.publish(channelFor(userId), JSON.stringify(event));
  } else {
    // The naive version: only sockets in THIS process. Kept behind a flag so
    // the multi-instance bug can be demonstrated.
    deliverLocal(userId, event);
  }
}

// Register a socket. Resolves once the Redis subscription is ACTIVE, so the
// caller can safely read the inbox afterwards without missing anything.
export async function addSocket(userId, ws) {
  let sockets = socketsByUser.get(userId);
  if (!sockets) {
    sockets = new Set();
    socketsByUser.set(userId, sockets);
  }
  sockets.add(ws);
  if (config.REALTIME_PUBSUB && sockets.size === 1) {
    await getSubscriber().subscribe(channelFor(userId));
  }
}

export async function removeSocket(userId, ws) {
  const sockets = socketsByUser.get(userId);
  if (!sockets) return;
  sockets.delete(ws);
  if (sockets.size === 0) {
    socketsByUser.delete(userId);
    // Last socket for this user here: stop receiving their messages.
    if (config.REALTIME_PUBSUB && subscriber) {
      await subscriber.unsubscribe(channelFor(userId)).catch(() => {});
    }
  }
}

export function deliverLocal(userId, event) {
  for (const ws of socketsByUser.get(userId) ?? []) {
    if (ws.replaying) {
      // Still sending this socket its missed items: hold live events until
      // the replay is done, so the client sees them in order.
      ws.pendingEvents.push(event);
    } else {
      sendSafely(ws, event);
    }
  }
}

/**
 * Send with BACKPRESSURE protection. ws.send() never blocks: if the client
 * reads slower than we write, data piles up in this process's memory
 * (bufferedAmount). One stuck phone on a bad network must not grow our
 * memory without limit, so past WS_MAX_BUFFERED_BYTES we disconnect it.
 * Nothing is lost: it reconnects and replays from the inbox table.
 * Returns true if sent.
 */
export function sendSafely(ws, event, maxBuffered = config.WS_MAX_BUFFERED_BYTES) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > maxBuffered) {
    logger.warn(
      { userId: ws.userId, bufferedAmount: ws.bufferedAmount },
      'Client too slow, disconnecting (it will replay on reconnect)',
    );
    ws.terminate();
    return false;
  }
  ws.send(JSON.stringify(event));
  return true;
}

export const connectedUserCount = () => socketsByUser.size;

export function connectedSocketCount() {
  let total = 0;
  for (const sockets of socketsByUser.values()) total += sockets.size;
  return total;
}

export async function closeHub() {
  socketsByUser.clear();
  if (subscriber) {
    await subscriber.quit().catch(() => {});
    subscriber = null;
  }
}
