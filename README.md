# WebSocket 后端开发复习笔记

收到 HTTP **101**、收到 **Pong**、收到“订单已提交”的 **ACK**，分别能证明什么？101 表示这一跳 HTTP/1.1 握手已切换协议；Pong 表示对端的 WebSocket 实现回应了探测；只有当业务约定“提交后再发 ACK”时，ACK 才能成为提交证据。以下五章从这三个观察点出发，沿一条连接走到断线恢复与线上排障。

WebSocket 让客户端和服务端在一条持续打开的连接上独立发送文本或二进制消息。以订单页为例，查询一次状态可以用一次 HTTP 请求；若页面持续接收状态更新，还要随时变更订阅，同一条双向连接就可以同时承载推送和命令。代价是后端需要管理每个在线连接的生命周期、待发送数据，以及掉线后如何补齐状态。[RFC 6455 §1.1–1.2](https://datatracker.ietf.org/doc/html/rfc6455#section-1.1)

## 从一个实验开始

在本目录使用 **Node.js 24** 和 npm。首次安装需要访问 npm registry；安装后，常规实验只在本机运行。若 PowerShell 的执行策略拦截 `npm.ps1`，可以将命令中的 `npm` 写成 `npm.cmd`。

```sh
npm ci
node --test --test-name-pattern=P5 labs/protocol.test.mjs
```

**先预测**：服务端先发送半条文本消息，再发 Ping，等到 Pong 后才发送剩余文本。客户端会先触发一次“半条消息”的业务回调吗？

**核对输出**：`pong=tick | messagesBeforeFinal=0 | complete=库存已更新`。Pong 已经回来时，应用收到的完整消息数仍是零。若把发送最后一片的动作删掉，就不能再期待完整消息回调。[分片实验与规范依据](docs/01-protocol.md)

运行全部自动实验：

```sh
npm test
```

测试使用临时端口并自行结束。TLS 实验需要 OpenSSL 3；缺少可执行文件时，此项会显示为跳过，可按第三章配置后重跑。第五章的真实 NGINX 实验有单独的启动、验证和退出步骤。示例固定使用 `ws` 8.23.1，依赖版本和校验值保存在锁文件中。[TLS 环境与运行步骤](docs/03-operations.md) · [代理实验](docs/05-proxy.md)

## 复习路线

| 章节 | 合上笔记要能回答 | 动手观察 |
| --- | --- | --- |
| [一、握手、帧与消息](docs/01-protocol.md) | 如何验证 Accept？子协议和压缩各协商什么？一个 TCP 读取、一个帧、一条消息之间是什么关系？ | 对真实握手独立计算 Accept；读取压缩位；解出掩码文本；观察分片中的 Ping |
| [二、生命周期与流量控制](docs/02-lifecycle.md) | 何时可以发送？如何识别失联？页面来不及处理报价时，队列该保留什么？ | 走过四种状态；比对 1000/1006；触发 `drain`；把 100 次报价合并为首尾两次交付 |
| [三、TLS、鉴权与停服](docs/03-operations.md) | TLS、Origin、会话和订单权限各解决什么？停服时看哪个计数？HTTP/2 握手成功看什么状态？ | 比对证书错误、401/403、应用拒绝及 1009；验证停服发 1001、Extended CONNECT 返回 200 |
| [四、重连与业务交付](docs/04-delivery.md) | 已提交但 ACK 丢失，重试会不会重复扣减？重连到另一台实例，该从哪条事件开始？ | 注入“提交后、确认前”断线；按游标重放；观察两个网关收到的版本顺序 |
| [五、反向代理与空闲超时](docs/05-proxy.md) | 直连正常、经代理却定时掉线，要查哪一跳？访问日志里的 101 和页面的 1006 能否同时成立？ | 通过真实 NGINX 查询同一订单，比对主动关闭与空闲超时的日志 |

协议字段查 RFC，浏览器行为查 WHATWG，参数和回调查所用库。每节把依据链接放在对应结论旁。第四章的 ACK、游标、快照和幂等键都是示例应用的约定；内存日志与进程内通知用于复现跨连接和跨监听端口的行为。[RFC 6455](https://datatracker.ietf.org/doc/html/rfc6455) · [WHATWG WebSockets](https://websockets.spec.whatwg.org/) · [ws 8.23.1 API](https://github.com/websockets/ws/blob/8.23.1/doc/ws.md)

## 用浏览器看一次完整会话

```sh
npm run demo
```

打开终端打印的浏览器入口（默认 `http://127.0.0.1:8765`）。在开发者工具中打开 **Network → WS** 保留握手和消息记录，再切到 **Console** 运行以下代码。先访问首页这一步会设置本机实验的会话 Cookie。

```js
{
  const url = new URL('/orders', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(url);
  ws.onopen = () => console.log('open', ws.readyState);
  ws.onmessage = ({ data }) => {
    console.log('收到', data);
    const message = JSON.parse(data);
    if (message.type === 'ready') {
      ws.send(JSON.stringify({ op: 'read', orderId: 'A-17' }));
    } else {
      ws.close(1000, 'done');
    }
  };
  ws.onclose = e => console.log('close', e.code, e.reason, e.wasClean);
}
```

预期依次看到 `open 1`、`{"type":"ready"}`、`{"type":"order","orderId":"A-17","status":"paid"}`、`close 1000 done true`。回到 Network 查看 `/orders` 的 HTTP/1.1 握手和消息方向：服务端先发 `ready`，随后客户端才查询订单。把订单号改成 `B-42` 重跑，握手仍然成功，业务回复变为 `forbidden`。终端按 Ctrl+C 停服。[订单服务源码](demo/orders.mjs)

## 按故障现象回顾

| 现象 | 先查什么 | 用哪个实验验证 |
| --- | --- | --- |
| 还没收到 `ready`，连接就失败 | 分清 TLS 验证、HTTP 升级响应和业务消息三个阶段 | 第三章 `wss-trust`、`origin-session` |
| 心跳正常，页面却显示旧报价 | 区分协议 Pong 与业务消费进度，观察待确认的序号 | 第二章 `lifecycle-heartbeat`、`lifecycle-pressure` |
| 每隔固定时间出现 1006 | 对齐代理的上游读取超时、最后一条上游消息、两端关闭记录 | 第五章空闲实验 |
| 重连后订单跳过了一个状态 | 比对最后连续应用的游标、日志保留起点和下一个版本 | 第四章 `resume`、`fanout` |
| 一次购物车修改疑似执行两次 | 跟踪同一请求 ID 的提交结果、回执和重试参数 | 第四章 `ack` |

第一遍逐章运行，第二遍只看表中的现象，先写下要找的证据，再用实验反查。能解释“另一端此时可能处于什么状态”，就能把这些本地观测用到服务端排障中。
