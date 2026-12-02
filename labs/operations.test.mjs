import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer as createHttp2Server } from 'node:http2';
import test from 'node:test';
import WebSocket from 'ws';
import { startOrders } from '../demo/orders.mjs';

async function setup(t) {
  const app = await startOrders();
  t.after(() => app.stop());
  const page = await fetch(app.origin);
  const cookie = page.headers.getSetCookie()[0].split(';')[0];
  await page.text();
  const url = app.origin.replace('http:', 'ws:') + '/orders';
  return { ...app, cookie, url };
}

async function enter({ origin, cookie, url }) {
  const ws = new WebSocket(url, { origin, headers: { Cookie: cookie } });
  const [ready] = await once(ws, 'message');
  assert.deepEqual(JSON.parse(ready), { type: 'ready' });
  return ws;
}

async function readOrder(ws, orderId) {
  const reply = once(ws, 'message');
  ws.send(JSON.stringify({ op: 'read', orderId }));
  return JSON.parse((await reply)[0]);
}

test('origin-session | 403 来源校验，401 会话校验，合法连接收到 ready', async t => {
  const app = await setup(t);
  for (const [origin, cookie, status] of [
    ['http://unlisted.example', app.cookie, 403],
    [app.origin, '', 401],
  ]) {
    const ws = new WebSocket(app.url, { origin, headers: { Cookie: cookie } });
    await assert.rejects(once(ws, 'open'), { message: 'Unexpected server response: ' + status });
  }
  const ws = await enter(app);
  assert.equal(app.metrics.rejected, 2);
  assert.equal(app.metrics.accepted, 1);
  ws.close(1000);
  await once(ws, 'close');
});

test('order-acl | A-17 返回 paid，B-42 返回 forbidden，非法命令关闭为 1008', async t => {
  const app = await setup(t);
  const ws = await enter(app);
  assert.deepEqual(await readOrder(ws, 'A-17'), { type: 'order', orderId: 'A-17', status: 'paid' });
  assert.deepEqual(await readOrder(ws, 'B-42'), { type: 'error', code: 'forbidden' });
  const closed = once(ws, 'close');
  ws.send('{}');
  assert.equal((await closed)[0], 1008);
  assert.equal(app.metrics.replies, 2);
});

test('payload-limit | 输入超过本服务 1024 字节的消息上限，收到 1009', async t => {
  const ws = await enter(await setup(t));
  const closed = once(ws, 'close');
  ws.send('x'.repeat(1025));
  assert.equal((await closed)[0], 1009);
});

test('drain | 停服时发 1001，服务端 active 从 1 回到 0', async t => {
  const app = await startOrders();
  let stopped;
  t.after(() => stopped ?? app.stop());
  const response = await fetch(app.origin);
  const cookie = response.headers.getSetCookie()[0].split(';')[0];
  await response.text();
  const ws = await enter({ origin: app.origin, cookie, url: app.origin.replace('http:', 'ws:') + '/orders' });
  assert.equal(app.metrics.active, 1);
  const closed = once(ws, 'close');
  stopped = app.stop();
  assert.equal((await closed)[0], 1001);
  await stopped;
  assert.deepEqual(app.metrics, { accepted: 1, rejected: 0, active: 0, replies: 0 });
});

test('h2-connect | 对端启用 Extended CONNECT，websocket 流收到 HTTP/2 200', async t => {
  const server = createHttp2Server({ settings: { enableConnectProtocol: true } });
  let request;
  server.on('stream', (stream, headers) => {
    request = headers;
    stream.respond({ ':status': 200 });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = connect('http://127.0.0.1:' + server.address().port);
  t.after(async () => {
    client.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  const [settings] = await once(client, 'remoteSettings');
  assert.equal(settings.enableConnectProtocol, true);
  const stream = client.request({
    ':method': 'CONNECT', ':protocol': 'websocket', ':path': '/orders',
    ':scheme': 'http', 'sec-websocket-version': '13',
  });
  const [response] = await once(stream, 'response');
  assert.equal(response[':status'], 200);
  assert.equal(request[':protocol'], 'websocket');
  assert.equal(request['sec-websocket-key'], undefined);
  stream.close();
});
