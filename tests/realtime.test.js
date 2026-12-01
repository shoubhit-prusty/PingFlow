import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import WebSocket from 'ws';
import { setupTestApp } from './helpers.js';
import { createRealtimeToken, verifyRealtimeToken } from '../src/realtime/token.js';
import { heartbeatSweep } from '../src/realtime/server.js';
import { sendSafely } from '../src/realtime/hub.js';
import { processDelivery } from '../src/workers/processDelivery.js';

describe('realtime token', () => {
  const claims = { tenantId: 't1', userId: 'u1', externalId: 'cust_1' };

  it('round-trips valid claims', () => {
    const { token } = createRealtimeToken(claims);
    expect(verifyRealtimeToken(token)).toMatchObject({ tid: 't1', uid: 'u1', sub: 'cust_1' });
  });

  it('rejects a tampered token (someone swaps in another user id)', () => {
    const { token } = createRealtimeToken(claims);
    const [, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ tid: 't1', uid: 'victim', sub: 'x', exp: 9e9 })).toString('base64url');
    expect(verifyRealtimeToken(`${forged}.${sig}`)).toBeNull();
  });

  it('rejects an expired token and garbage', () => {
    const { token } = createRealtimeToken(claims, Date.now() - 2 * 60 * 60 * 1000);
    expect(verifyRealtimeToken(token)).toBeNull();
    expect(verifyRealtimeToken('nope')).toBeNull();
    expect(verifyRealtimeToken(undefined)).toBeNull();
  });
});

describe('heartbeat and backpressure', () => {
  const fakeSocket = (over = {}) => ({
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    isAlive: true,
    ping: vi.fn(),
    send: vi.fn(),
    terminate: vi.fn(),
    ...over,
  });

  it('pings live sockets and terminates ones that missed the last pong', () => {
    const alive = fakeSocket();
    const dead = fakeSocket({ isAlive: false });

    expect(heartbeatSweep([alive, dead])).toBe(1);
    expect(dead.terminate).toHaveBeenCalled();
    expect(alive.ping).toHaveBeenCalled();
    expect(alive.isAlive).toBe(false); // must answer before the next sweep

    expect(heartbeatSweep([alive])).toBe(1); // never answered -> gone
    expect(alive.terminate).toHaveBeenCalled();
  });

  it('disconnects a client whose send buffer is over the limit', () => {
    const slow = fakeSocket({ bufferedAmount: 2_000_000 });
    const fast = fakeSocket();

    expect(sendSafely(slow, { type: 'x' }, 1_000_000)).toBe(false);
    expect(slow.terminate).toHaveBeenCalled();
    expect(slow.send).not.toHaveBeenCalled();

    expect(sendSafely(fast, { type: 'x' }, 1_000_000)).toBe(true);
    expect(fast.send).toHaveBeenCalledWith('{"type":"x"}');
  });
});

describe('in-app inbox + WebSocket', () => {
  let t;
  let apiKey;
  let baseUrl;
  let wsUrl;
  const openSockets = [];

  beforeAll(async () => {
    t = await setupTestApp();
    ({ apiKey } = await t.newTenantWithTemplate('Realtime Tenant'));
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = t.app.server.address();
    baseUrl = `http://127.0.0.1:${port}`;
    wsUrl = `ws://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    for (const ws of openSockets) ws.terminate();
    await t.close();
  });

  // Send an in-app notification and push it all the way through.
  async function deliverInApp(userId, orderId, name = 'Asha') {
    const { body } = await t.sendNotification(apiKey, {
      user: { id: userId },
      channels: ['in_app'],
      template: 'order_confirmed',
      data: { name, orderId },
    });
    const { in_app: delivery } = await t.route(apiKey, body.id);
    await processDelivery(delivery.id);
    return body.id;
  }

  const inbox = (userId, query = '') =>
    t.http().get(`/v1/users/${userId}/inbox${query}`).set('X-API-Key', apiKey);

  async function token(userId) {
    const res = await t.http().post(`/v1/users/${userId}/realtime-token`).set('X-API-Key', apiKey);
    expect(res.status).toBe(201);
    return res.body;
  }

  // Open a socket and collect its messages.
  function connect(path) {
    const ws = new WebSocket(`${wsUrl}${path}`);
    openSockets.push(ws);
    const messages = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw)));
    const opened = new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.once('error', reject);
    });
    const until = async (pred, timeoutMs = 3000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (pred(messages)) return messages;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out; got ${JSON.stringify(messages)}`);
    };
    return { ws, messages, opened, until };
  }

  it('writes in-app notifications to the inbox as plain text', async () => {
    await deliverInApp('cust_plain', 'QB-1', '<b>Evil</b>');

    const res = await inbox('cust_plain');
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({
      id: expect.any(Number),
      title: 'Order QB-1',
      body: 'Hi <b>Evil</b>, order QB-1 shipped.', // stored as text; clients use textContent
      readAt: null,
      category: 'transactional',
    });
  });

  it('pages with a cursor, newest first, and reports unread', async () => {
    for (const n of [1, 2, 3, 4, 5]) await deliverInApp('cust_pages', `P-${n}`);

    const p1 = await inbox('cust_pages', '?limit=2');
    const p2 = await inbox('cust_pages', `?limit=2&cursor=${p1.body.nextCursor}`);
    const p3 = await inbox('cust_pages', `?limit=2&cursor=${p2.body.nextCursor}`);

    const titles = (p) => p.body.data.map((i) => i.title);
    expect(titles(p1)).toEqual(['Order P-5', 'Order P-4']);
    expect(titles(p2)).toEqual(['Order P-3', 'Order P-2']);
    expect(titles(p3)).toEqual(['Order P-1']);
    expect(p3.body.nextCursor).toBeNull();
    expect(p1.body.unreadCount).toBe(5);
  });

  it('marks items read / unread and filters unread', async () => {
    await deliverInApp('cust_read', 'R-1');
    await deliverInApp('cust_read', 'R-2');
    const [newest] = (await inbox('cust_read')).body.data;

    const patch = await t
      .http()
      .patch(`/v1/users/cust_read/inbox/${newest.id}`)
      .set('X-API-Key', apiKey)
      .send({ read: true });
    expect(patch.status).toBe(200);
    expect(patch.body.readAt).not.toBeNull();

    const unread = await inbox('cust_read', '?unread=true');
    expect(unread.body.data.map((i) => i.title)).toEqual(['Order R-1']);
    expect(unread.body.unreadCount).toBe(1);

    const back = await t
      .http()
      .patch(`/v1/users/cust_read/inbox/${newest.id}`)
      .set('X-API-Key', apiKey)
      .send({ read: false });
    expect(back.body.readAt).toBeNull();
  });

  it("can't touch another user's items, and validates input", async () => {
    await deliverInApp('cust_owner', 'O-1');
    const [item] = (await inbox('cust_owner')).body.data;
    await token('cust_other'); // creates the other user

    const res = await t
      .http()
      .patch(`/v1/users/cust_other/inbox/${item.id}`)
      .set('X-API-Key', apiKey)
      .send({ read: true });
    expect(res.status).toBe(404);
    expect((await inbox('nobody')).status).toBe(404);
    expect((await inbox('cust_owner', '?cursor=abc')).status).toBe(400);
  });

  it('pushes a new in-app notification live over the WebSocket', async () => {
    const { path } = await token('cust_live');
    const client = connect(path);
    await client.opened;

    await deliverInApp('cust_live', 'L-1');

    const [msg] = await client.until((m) => m.length >= 1);
    expect(msg).toMatchObject({ type: 'notification', item: { title: 'Order L-1' } });
  });

  it('on reconnect, replays everything newer than lastSeenId', async () => {
    await deliverInApp('cust_replay', 'A');
    const [seen] = (await inbox('cust_replay')).body.data;
    // While "offline", two more arrive.
    await deliverInApp('cust_replay', 'B');
    await deliverInApp('cust_replay', 'C');

    const { path } = await token('cust_replay');
    const client = connect(`${path}&lastSeenId=${seen.id}`);
    await client.opened;

    const msgs = await client.until((m) => m.some((x) => x.type === 'replay_complete'));
    expect(msgs.filter((x) => x.type === 'notification').map((x) => x.item.title)).toEqual([
      'Order B',
      'Order C',
    ]);
    expect(msgs.at(-1)).toEqual({ type: 'replay_complete', count: 2, truncated: false });
  });

  it('rejects a bad token with 401 before any WebSocket exists', async () => {
    const client = connect('/v1/realtime?token=forged.token');
    await expect(client.opened).rejects.toThrow('HTTP 401');
  });

  it('still serves normal HTTP on the same port', async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
  });
});
