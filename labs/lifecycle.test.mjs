import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import WebSocket, { WebSocketServer, createWebSocketStream } from 'ws';

async function listen(t) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(async () => {
    for (const peer of server.clients) peer.terminate();
    const closed = once(server, 'close');
    server.close();
    await closed;
  });
  return server;
}

function connect(server, options = {}) {
  return new WebSocket(`ws://127.0.0.1:${server.address().port}`, options);
}

async function pair(t, options) {
  const server = await listen(t);
  const accepted = once(server, 'connection');
  const client = connect(server, options);
  const [[peer]] = await Promise.all([accepted, once(client, 'open')]);
  return { peer, client };
}

test('lifecycle-state | observe all four client states', async (t) => {
  const server = await listen(t);
  const client = connect(server);
  const states = [client.readyState];
  assert.throws(() => client.send('early'), /CONNECTING/);
  await once(client, 'open');
  states.push(client.readyState);
  const closed = once(client, 'close');
  client.close(1000);
  states.push(client.readyState);
  await closed;
  states.push(client.readyState);
  assert.deepEqual(states, [0, 1, 2, 3]);
  t.diagnostic(`readyState = ${states.join(' -> ')}`);
});

test('lifecycle-push | server publishes first, client replies independently', async (t) => {
  const { client, peer } = await pair(t);
  const update = once(client, 'message');
  peer.send(JSON.stringify({ type: 'quote', seq: 7 }));
  const [data] = await update;
  const quote = JSON.parse(data);
  assert.deepEqual(quote, { type: 'quote', seq: 7 });

  const reply = once(peer, 'message');
  client.send(JSON.stringify({ type: 'seen', seq: quote.seq }));
  const [ack] = await reply;
  assert.deepEqual(JSON.parse(ack), { type: 'seen', seq: 7 });
  t.diagnostic('server -> quote(7) -> client -> seen(7) -> server');
});

// A scheduler calls tick(now) during each sweep. Injecting time lets the test
// exercise the actual network exchange without depending on timer precision.
function monitor(peer, graceMs) {
  let sequence = 0;
  let pending;
  peer.on('pong', (data) => {
    if (pending && data.toString() === pending.id) pending = undefined;
  });
  return function tick(now) {
    if (peer.readyState !== WebSocket.OPEN) return;
    if (pending) {
      if (now >= pending.deadline) peer.terminate();
      return;
    }
    pending = { id: String(++sequence), deadline: now + graceMs };
    peer.ping(pending.id);
  };
}

test('lifecycle-heartbeat | matching Pong permits the next probe', async (t) => {
  const { peer } = await pair(t);
  const tick = monitor(peer, 5000);
  for (const [time, id] of [[0, '1'], [5000, '2']]) {
    const pong = once(peer, 'pong');
    tick(time);
    const [payload] = await pong;
    assert.equal(payload.toString(), id);
  }
  t.diagnostic('Pong(1), Pong(2)');
});

test('lifecycle-heartbeat | reclaim an unresponsive connection at the deadline', async (t) => {
  const { peer, client } = await pair(t, { autoPong: false });
  const tick = monitor(peer, 5000);
  const ping = once(client, 'ping');
  tick(0);
  const [probe] = await ping;
  assert.equal(probe.toString(), '1');
  tick(4999);
  assert.equal(peer.readyState, WebSocket.OPEN);
  const closed = once(client, 'close');
  tick(5000);
  const [code] = await closed;
  assert.equal(code, 1006);
  t.diagnostic('no Pong at 5000 ms -> terminate -> client sees 1006');
});

test('lifecycle-close | peer receives code and UTF-8 reason', async (t) => {
  const { peer, client } = await pair(t);
  const closed = Promise.all([once(peer, 'close'), once(client, 'close')]);
  peer.close(1000, '订阅结束');
  for (const [code, reason] of await closed) {
    assert.equal(code, 1000);
    assert.equal(reason.toString(), '订阅结束');
  }
  t.diagnostic('client and server: 1000 订阅结束');
});

test('lifecycle-abort | disconnect without a Close frame', async (t) => {
  const { peer, client } = await pair(t);
  const closed = once(client, 'close');
  peer.terminate();
  const [code, reason] = await closed;
  assert.equal(code, 1006);
  assert.equal(reason.length, 0);
  t.diagnostic('client: 1006, empty reason');
});

test('lifecycle-drain | pause writes at the stream high water mark', async (t) => {
  const { peer, client } = await pair(t);
  const writable = createWebSocketStream(peer, { highWaterMark: 1 });
  for (const value of ['a', 'b']) {
    const message = once(client, 'message');
    const mayContinue = writable.write(Buffer.from(value));
    assert.equal(mayContinue, false);
    if (!mayContinue) await once(writable, 'drain');
    const [data] = await message;
    assert.equal(data.toString(), value);
  }
  t.diagnostic('a: write=false -> drain; b: write=false -> drain');
});

test('lifecycle-pressure | coalesce price snapshots until the consumer acknowledges', async (t) => {
  const { peer, client } = await pair(t);
  let unacknowledged;
  let latest;
  const sent = [];

  function publish(seq) {
    if (unacknowledged !== undefined) {
      latest = seq;
      return;
    }
    unacknowledged = seq;
    sent.push(seq); // Test recorder. Only two slots above belong to the sender.
    peer.send(String(seq));
  }

  peer.on('message', (ack) => {
    if (ack.toString() !== `seen ${unacknowledged}`) return;
    unacknowledged = undefined;
    if (latest !== undefined) {
      const next = latest;
      latest = undefined;
      publish(next);
    }
  });

  const first = once(client, 'message');
  for (let seq = 1; seq <= 100; seq++) publish(seq);
  assert.equal((await first)[0].toString(), '1');
  assert.deepEqual(sent, [1]);
  assert.equal(latest, 100);

  const last = once(client, 'message');
  client.send('seen 1');
  assert.equal((await last)[0].toString(), '100');
  assert.deepEqual(sent, [1, 100]);
  const acknowledged = once(peer, 'message');
  client.send('seen 100');
  await acknowledged;
  assert.equal(unacknowledged, undefined);
  assert.equal(latest, undefined);
  t.diagnostic('100 snapshots produced -> delivered [1, 100] -> both slots free');
});
