import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';

// 每次等待都有期限，断言失败时也会关闭服务器和它已接受的连接。
function waitFor(emitter, event) {
  return once(emitter, event, { signal: AbortSignal.timeout(5000) });
}

async function startServer(t, accept) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server.on('connection', accept);
  await waitFor(server, 'listening');
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  return server;
}

async function connect(server) {
  const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  await waitFor(socket, 'open');
  return socket;
}

function send(socket, message) {
  socket.send(JSON.stringify(message));
}

async function receive(socket) {
  const [payload] = await waitFor(socket, 'message');
  return JSON.parse(payload.toString());
}

async function request(socket, message) {
  const response = receive(socket);
  send(socket, message);
  return response;
}

function retryDelay(attempt, random = Math.random) {
  const ceilingMs = Math.min(8000, 500 * 2 ** attempt);
  return Math.floor(random() * ceilingMs);
}

test('backoff | 有上限的随机退避', (t) => {
  const attempts = [0, 1, 2, 3, 4, 5];
  const delays = attempts.map((n) => retryDelay(n, () => 0.5));
  assert.deepEqual(delays, [250, 500, 1000, 2000, 4000, 4000]);
  assert.equal(retryDelay(4, () => 0.25), 2000);
  assert.equal(retryDelay(4, () => 0.75), 6000);
  t.diagnostic(`延迟 (ms) = ${delays.join(', ')}；第 5 次重试的两个客户端分别等待 2000 和 6000 ms`);
});

const orderEvents = [
  { seq: 1, state: 'created' },
  { seq: 2, state: 'paid' },
  { seq: 3, state: 'shipped' },
];

// 同一笔订单有一条编号连续的日志。先计算整页的结果，再替换本地状态。
function applyEvents(checkpoint, events) {
  let next = checkpoint;
  for (const event of events) {
    if (event.seq <= next.seq) continue;
    if (event.seq !== next.seq + 1) throw new Error(`gap after ${next.seq}`);
    next = { seq: event.seq, state: event.state };
  }
  return next;
}

test('resume | 重连后按游标补齐，历史过期时读取快照', async (t) => {
  const log = [orderEvents[0]];
  const server = await startServer(t, (peer) => {
    peer.on('message', (raw) => {
      const { after } = JSON.parse(raw.toString());
      if (after < log[0].seq - 1) {
        send(peer, { type: 'snapshot', checkpoint: log.at(-1) });
        return;
      }
      send(peer, { type: 'events', items: log.filter((event) => event.seq > after) });
    });
  });
  let checkpoint = { seq: 0, state: 'unknown' };
  const first = await connect(server);
  const page = await request(first, { after: checkpoint.seq });
  checkpoint = applyEvents(checkpoint, page.items);
  assert.deepEqual(checkpoint, orderEvents[0]);
  const closed = waitFor(first, 'close');
  first.terminate();
  assert.equal((await closed)[0], 1006);

  log.push(...orderEvents.slice(1));
  const second = await connect(server);
  const replay = await request(second, { after: checkpoint.seq });
  assert.deepEqual(replay.items.map((event) => event.seq), [2, 3]);
  checkpoint = applyEvents(checkpoint, replay.items);
  assert.deepEqual(checkpoint, orderEvents[2]);
  assert.equal(applyEvents(checkpoint, replay.items), checkpoint);

  log.splice(0, 2); // 旧客户端 after=1 需要的事件 2 已过期。
  const reset = await request(second, { after: 1 });
  assert.deepEqual(reset, { type: 'snapshot', checkpoint });
  t.diagnostic('游标 1 → 重放 [2, 3] → shipped@3；裁剪历史后，旧游标 1 收到 shipped@3 快照');
});

test('ack | 已提交而确认丢失时，重试复用请求 ID', async (t) => {
  const receipts = new Map(); // 固定为一位用户、一笔订单。
  let units = 0;
  const server = await startServer(t, (peer) => {
    peer.on('message', (raw) => {
      const { requestId, add } = JSON.parse(raw.toString());
      const saved = receipts.get(requestId);
      if (saved) {
        send(peer, saved.add === add ? saved.ack : { error: 'request_id_conflict' });
        return;
      }
      units += add;
      const ack = { type: 'ack', requestId, units };
      receipts.set(requestId, { add, ack });
      peer.terminate(); // 确定性故障注入：提交成功后、发送首次 ACK 前断开。
    });
  });
  const command = { requestId: 'cart-change-42', add: 2 };
  const first = await connect(server);
  const closed = waitFor(first, 'close');
  send(first, command);
  assert.equal((await closed)[0], 1006);
  assert.equal(units, 2);
  const second = await connect(server);
  const ack = await request(second, command);
  assert.deepEqual(ack, { type: 'ack', requestId: command.requestId, units: 2 });
  assert.deepEqual(await request(second, { ...command, add: 7 }), { error: 'request_id_conflict' });
  assert.equal(units, 2);
  t.diagnostic('首次收不到 ACK；重试收到 units=2；同 ID 改数量被拒绝，最终数量仍为 2');
});

test('fanout | 两个实例共享在线通知，订阅者可发现版本缺口', async (t) => {
  const bus = new EventEmitter();
  async function startGateway() {
    const server = await startServer(t, (publisher) => {
      publisher.on('message', (raw) => bus.emit('order-42', JSON.parse(raw.toString())));
    });
    const broadcast = (event) => {
      for (const peer of server.clients) {
        if (peer.readyState === WebSocket.OPEN) send(peer, event);
      }
    };
    bus.on('order-42', broadcast);
    t.after(() => bus.off('order-42', broadcast));
    return server;
  }
  const gatewayA = await startGateway();
  const gatewayB = await startGateway();
  const sender = await connect(gatewayA);
  const firstSeen = receive(sender);
  send(sender, orderEvents[0]);
  assert.deepEqual(await firstSeen, orderEvents[0]);

  // B 的客户端订阅较晚。总线按发布顺序转发，业务编号由外部生成。
  const late = await connect(gatewayB);
  const acrossInstances = receive(late);
  send(sender, orderEvents[2]);
  const observed = await acrossInstances;
  assert.deepEqual(observed, orderEvents[2]);
  assert.throws(() => applyEvents({ seq: 0 }, [observed]), /gap after 0/);
  const delayed = receive(late);
  send(sender, orderEvents[1]);
  assert.deepEqual(await delayed, orderEvents[1]);
  t.diagnostic('A 发布顺序 [1, 3, 2]；B 上的晚到客户端依次收到 [3, 2]，从游标 0 应用 3 时检测到缺口');
});
