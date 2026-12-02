import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';

// Return both ends of one real connection, together with their handshake evidence.
async function connectPair(t, options = {}, protocols = [], clientOptions = {}) {
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    perMessageDeflate: false,
    ...options
  });
  t.after(async () => {
    for (const peer of server.clients) peer.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  await once(server, 'listening');
  const connected = once(server, 'connection');
  const client = new WebSocket(
    `ws://127.0.0.1:${server.address().port}/events`, protocols, clientOptions
  );
  const [[peer, request], [response]] = await Promise.all([
    connected, once(client, 'upgrade'), once(client, 'open')
  ]);
  return { peer, request, response, client };
}

test('P1 HTTP/1.1 handshake', { timeout: 5000 }, async (t) => {
  const { request, response } = await connectPair(t);
  const key = request.headers['sec-websocket-key'];
  const accept = createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11', 'ascii')
    .digest('base64');

  assert.equal(request.method, 'GET');
  assert.equal(request.url, '/events');
  assert.equal(request.httpVersion, '1.1');
  assert.equal(request.headers['sec-websocket-version'], '13');
  assert.equal(Buffer.from(key, 'base64').length, 16);
  for (const headers of [request.headers, response.headers]) {
    assert.equal(headers.upgrade.toLowerCase(), 'websocket');
    assert.ok(headers.connection.toLowerCase().split(/\s*,\s*/).includes('upgrade'));
  }
  assert.equal(response.statusCode, 101);
  assert.equal(response.headers['sec-websocket-accept'], accept);
  t.diagnostic('GET /events HTTP/1.1 → 101 | keyBytes=16 | acceptMatches=true');
});

test('P2 negotiate protocol and compression', { timeout: 5000 }, async (t) => {
  for (const enabled of [false, true]) {
    const { client, peer, request, response } = await connectPair(t, {
      handleProtocols: (offered) => offered.has('events.v2') && 'events.v2',
      perMessageDeflate: enabled
    }, ['events.v1', 'events.v2'], { perMessageDeflate: true });

    assert.match(request.headers['sec-websocket-extensions'], /permessage-deflate/);
    assert.equal(response.headers['sec-websocket-protocol'], 'events.v2');
    assert.equal(client.protocol, 'events.v2');
    assert.equal(client.extensions, enabled ? 'permessage-deflate' : '');

    // Observe only the first byte of the first data frame, without assuming a
    // network read contains the entire frame. The server sends after setup.
    const wireData = once(response.socket, 'data');
    const delivered = once(client, 'message');
    const payload = 'item updated\n'.repeat(256);
    peer.send(payload, { compress: true });
    const [chunk] = await wireData;
    const [data, isBinary] = await delivered;
    assert.equal(Boolean(chunk[0] & 0x40), enabled);
    assert.equal(isBinary, false);
    assert.equal(data.toString(), payload);
    t.diagnostic(`protocol=${client.protocol} | RSV1=${Number(enabled)} | decodedBytes=${data.length}`);
  }
});

test('P3 decode the RFC 6455 masked Hello example', (t) => {
  const frame = Buffer.from('818537fa213d7f9f4d5158', 'hex');
  const fin = frame[0] >> 7;
  const opcode = frame[0] & 0x0f;
  const mask = frame[1] >> 7;
  const length = frame[1] & 0x7f; // Short payload in this RFC example.
  const maskingKey = frame.subarray(2, 6);
  const payload = Buffer.from(frame.subarray(6));
  for (let i = 0; i < payload.length; i++) payload[i] ^= maskingKey[i % 4];

  assert.deepEqual([fin, opcode, mask, length], [1, 1, 1, 5]);
  assert.equal(payload.length, length);
  assert.equal(payload.toString(), 'Hello');
  t.diagnostic('FIN=1 | opcode=1 | MASK=1 | length=5 | text=Hello');
});

test('P4 message type and server push', { timeout: 5000 }, async (t) => {
  const { peer, client } = await connectPair(t);
  const pushed = once(client, 'message');
  peer.send('订阅已建立');
  const [text, textIsBinary] = await pushed;
  assert.equal(text.toString(), '订阅已建立');
  assert.equal(textIsBinary, false);
  const uploaded = once(peer, 'message');
  client.send(Buffer.from([0x00, 0xff]));
  const [bytes, bytesAreBinary] = await uploaded;
  assert.equal(bytesAreBinary, true);
  assert.deepEqual(bytes, Buffer.from([0x00, 0xff]));
  t.diagnostic('server → client: 订阅已建立 (text) | client → server: 00ff (binary)');
});

test('P5 ping between text fragments', { timeout: 5000 }, async (t) => {
  const { client, peer } = await connectPair(t);
  const messages = [];
  client.on('message', (data) => messages.push(data.toString()));
  const pong = once(peer, 'pong');
  peer.send('库存', { fin: false });
  peer.ping('tick');
  const [pongData] = await pong;
  assert.equal(pongData.toString(), 'tick');
  assert.deepEqual(messages, []);
  const complete = once(client, 'message');
  peer.send('已更新', { fin: true });
  await complete;
  assert.deepEqual(messages, ['库存已更新']);
  t.diagnostic('pong=tick | messagesBeforeFinal=0 | complete=库存已更新');
});
