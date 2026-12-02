import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, STATUS_CODES } from 'node:http';
import { WebSocketServer } from 'ws';

// Loopback classroom fixture: visiting / gives everyone the same demo identity.
export async function startOrders({ port = 0, publicOrigin } = {}) {
  const session = 'demo_session=' + randomBytes(24).toString('hex');
  const visibleOrders = new Map([['A-17', 'paid']]);
  const wsServer = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const metrics = { accepted: 0, rejected: 0, active: 0, replies: 0 };
  let origin;

  const server = createServer((req, res) => {
    if (req.url !== '/' || req.method !== 'GET') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': session + '; HttpOnly; SameSite=Strict; Path=/',
    });
    res.end('订单实验已就绪。打开开发者工具，在 Console 中运行 README 的浏览器示例。');
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    function reject(code) {
      metrics.rejected++;
      socket.end('HTTP/1.1 ' + code + ' ' + STATUS_CODES[code] +
        '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
    if (req.url !== '/orders') return reject(404);
    if (req.headers.origin !== origin) return reject(403);
    const cookies = (req.headers.cookie ?? '').split(';').map(field => field.trim());
    if (!cookies.includes(session)) return reject(401);
    wsServer.handleUpgrade(req, socket, head, ws => wsServer.emit('connection', ws));
  });

  wsServer.on('connection', ws => {
    metrics.accepted++;
    metrics.active++;
    ws.on('close', () => metrics.active--);
    ws.on('error', error => console.warn('WebSocket', error.code ?? error.name));
    ws.send(JSON.stringify({ type: 'ready' }));
    ws.on('message', (bytes, binary) => {
      if (binary) return ws.close(1003, 'text required');
      let command;
      try {
        command = JSON.parse(bytes.toString());
      } catch {
        return ws.close(1008, 'invalid JSON');
      }
      if (command?.op !== 'read' || typeof command.orderId !== 'string') {
        return ws.close(1008, 'invalid command');
      }
      const status = visibleOrders.get(command.orderId);
      const reply = status
        ? { type: 'order', orderId: command.orderId, status }
        : { type: 'error', code: 'forbidden' };
      ws.send(JSON.stringify(reply));
      metrics.replies++;
    });
  });

  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const localOrigin = 'http://127.0.0.1:' + server.address().port;
  origin = publicOrigin ?? localOrigin;
  return {
    localOrigin, origin, metrics,
    async stop() {
      const stopped = new Promise(resolve => server.close(resolve));
      const drained = new Promise(resolve => wsServer.close(resolve));
      for (const ws of wsServer.clients) ws.close(1001, 'server shutdown');
      const deadline = setTimeout(() => {
        for (const ws of wsServer.clients) ws.terminate();
      }, 1000);
      try {
        await Promise.all([stopped, drained]);
      } finally {
        clearTimeout(deadline);
      }
    },
  };
}
