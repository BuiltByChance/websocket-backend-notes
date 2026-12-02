import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';

const origin = 'http://127.0.0.1:8766';
const idle = process.argv.includes('--idle');
const signal = AbortSignal.timeout(15_000);
const page = await fetch(origin, { signal });
assert.equal(page.status, 200);
const cookie = page.headers.getSetCookie()[0]?.split(';')[0];
assert.ok(cookie?.startsWith('demo_session='));
await page.text();
console.log('GET / 200 | session cookie received');

const ws = new WebSocket('ws://127.0.0.1:8766/orders', { origin, headers: { Cookie: cookie } });
ws.on('upgrade', (response) => console.log('GET /orders', response.statusCode));
try {
  const [ready] = await once(ws, 'message', { signal });
  assert.deepEqual(JSON.parse(ready), { type: 'ready' });
  const reply = once(ws, 'message', { signal });
  ws.send(JSON.stringify({ op: 'read', orderId: 'A-17' }));
  const [bytes] = await reply;
  const order = JSON.parse(bytes);
  assert.deepEqual(order, { type: 'order', orderId: 'A-17', status: 'paid' });
  console.log(order.orderId, order.status);
  const closed = once(ws, 'close', { signal });
  if (!idle) ws.close(1000, 'done');
  const [code] = await closed;
  assert.equal(code, idle ? 1006 : 1000);
  console.log('close', code);
} finally {
  if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
}
