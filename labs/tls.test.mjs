import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, unlink, rmdir } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';

const openssl = process.env.OPENSSL_BIN || 'openssl';
const unavailable = spawnSync(openssl, ['version']).error?.code === 'ENOENT';

test('wss-trust | 自签证书默认被拒，显式信任且 IP 匹配时收到 secure', {
  skip: unavailable && '需要 OpenSSL 3，可用 OPENSSL_BIN 指定路径，见第 3 章',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ws-notes-tls-'));
  const keyFile = join(dir, 'key.pem');
  const certFile = join(dir, 'cert.pem');
  t.after(async () => {
    for (const file of [keyFile, certFile]) {
      await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(dir);
  });
  execFileSync(openssl, [
    'req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1',
    '-subj', '/CN=ws-local-lab', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', keyFile, '-out', certFile,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const cert = await readFile(certFile);
  const server = createServer({ key: await readFile(keyFile), cert });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', ws => ws.send('secure'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const peer of sockets.clients) peer.terminate();
    sockets.close();
    await new Promise(resolve => server.close(resolve));
  });
  const url = 'wss://127.0.0.1:' + server.address().port;
  const untrusted = new WebSocket(url);
  await assert.rejects(once(untrusted, 'open'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  const wrongName = new WebSocket(url, { ca: cert, servername: 'different.example' });
  await assert.rejects(once(wrongName, 'open'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  const ws = new WebSocket(url, { ca: cert });
  const [message] = await once(ws, 'message');
  assert.equal(message.toString(), 'secure');
  ws.close(1000);
  await once(ws, 'close');
  t.diagnostic('不受信任 → 自签证书错误；名称不匹配 → SAN 错误；信任证书且 IP 匹配 → secure');
});
