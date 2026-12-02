# 连接生命周期、心跳与背压

设想你维护一个行情订阅服务。连接刚建立时，服务端要能主动报价。客户端进入后台后，你要判断链路是否仍然可用，以及页面能否跟上报价速度。本章沿着这条连接追踪每个判断能依据什么证据。

在项目根目录完成 `npm ci` 后，可一次运行本章全部八个测试。每个测试自行启动回环地址上的服务端和客户端，结束后释放端口。运行单个实验的命令列在各节。[实验源码](../labs/lifecycle.test.mjs)

```sh
node --test labs/lifecycle.test.mjs
```

## 1. 何时可以发送第一条消息

客户端构造函数返回时，握手通常仍在进行。把首次订阅放在 `open` 回调中。处理外部发布任务时，可先检查 `readyState === OPEN`，同时处理随后发生的发送或连接错误。每个状态描述的都是**本端**对连接的认识。[WHATWG WebSocket 接口](https://websockets.spec.whatwg.org/#the-websocket-interface)

| 状态 | 本端观察 | 应用动作 |
| --- | --- | --- |
| 0 · CONNECTING | 已创建对象，等待握手 | 注册事件处理函数 |
| 1 · OPEN | 握手完成 | 开始订阅、接收推送 |
| 2 · CLOSING | 正在关闭连接 | 停止向这条连接分配新消息 |
| 3 · CLOSED | 连接已结束，或连接建立失败 | 释放订阅、队列和定时器 |

```sh
node --test --test-name-pattern=lifecycle-state labs/lifecycle.test.mjs
```

观察 `readyState = 0 -> 1 -> 2 -> 3`。测试在调用 `close(1000)` 后立即读取到 2，收到 `close` 事件后读取到 3。测试还断言刚创建客户端就 `send('early')` 会抛错。这组状态序列对应此次成功建连、主动关闭的路径。

## 2. 服务端能否先说话

握手完成后，双方各自决定何时发送消息。行情服务接到新报价后即可向订阅者发送快照。业务层若想知道客户端处理到了哪条报价，可以定义 `seq` 和 `seen` 消息，约定客户端在完成处理后给出确认。WebSocket 负责携带消息，字段含义由订阅服务和客户端共同定义。[RFC 6455 §6 数据传输](https://datatracker.ietf.org/doc/html/rfc6455#section-6)

```sh
node --test --test-name-pattern=lifecycle-push labs/lifecycle.test.mjs
```

实验中，客户端连上后一直等待消息。服务端先发 `{"type":"quote","seq":7}`，客户端读出序号，再回 `{"type":"seen","seq":7}`。输出 `server -> quote(7) -> client -> seen(7) -> server`。源码分别在接收端断言两条消息的内容。

## 3. 心跳能证明哪一层还活着

一次探测只保留一个待确认编号。服务端发出带编号的 Ping，记录截止时间。客户端 WebSocket 实现通常自动回复载荷相同的 Pong。收到匹配的 Pong，说明这次探测抵达对端且回包抵达本端。浏览器脚本没有协议级 `ping()` 或 `pong` 事件。如需观察页面业务处理进度，可使用上节的应用确认。[RFC 6455 §5.5.2–3](https://datatracker.ietf.org/doc/html/rfc6455#section-5.5.2) · [WHATWG Ping 与 Pong](https://websockets.spec.whatwg.org/#ping-and-pong-frames)

```sh
node --test --test-name-pattern=lifecycle-heartbeat labs/lifecycle.test.mjs
```

这个命令验证两条路径。

| 客户端行为 | 服务端判断 | 可观察结果 |
| --- | --- | --- |
| 正常自动回 Pong | 收到与当前编号匹配的回包后，下一轮允许再发 | `Pong(1), Pong(2)` |
| 测试客户端关闭自动回包 | 截止前继续等待，在截止时强制回收连接 | 4999 ms 时服务端仍为 OPEN，5000 ms 时回收，客户端看到 1006 |

两次实验都实际交换控制帧。第二次让测试代码向巡检函数传入时间，避免依赖休眠时长。部署时可用共享定时器按单调时钟巡检，并在服务关闭时清理定时器。设置等待窗口时要计入网络往返与事件循环延迟，超时表示此次探测未在窗口内成功。[ws 官方心跳示例](https://github.com/websockets/ws#how-to-detect-and-close-broken-connections)

## 4. 用关闭帧解释正常结束和异常断开

一端调用 `close(code, reason)` 发起关闭握手，停止发送数据帧。尚未发送 Close 的对端收到后回复 Close，再结束底层连接。Close 是控制帧，其载荷最多 125 字节。携带状态码时占用前 2 字节，原因文本还有最多 123 个 **UTF-8 字节**。同时发起关闭时，两端分别记录首先收到的 Close，记录的码可能不同。[RFC 6455 §5.5.1](https://datatracker.ietf.org/doc/html/rfc6455#section-5.5.1) · [RFC 6455 §7.1.5](https://datatracker.ietf.org/doc/html/rfc6455#section-7.1.5)

```sh
node --test --test-name-pattern=lifecycle-close labs/lifecycle.test.mjs
node --test --test-name-pattern=lifecycle-abort labs/lifecycle.test.mjs
```

第一个实验由服务端调用 `close(1000, '订阅结束')`，双方都记录 `1000 订阅结束`。第二个仅把服务端的动作换成 `terminate()`，客户端记录 `1006, empty reason`。这个 1006 由客户端本地产生，协议禁止将它写入 Close 帧。排查线上 1006 时，需要结合握手结果、最后一次心跳时间和服务端或代理的关闭记录，才能继续定位。[RFC 6455 §7.4.1](https://datatracker.ietf.org/doc/html/rfc6455#section-7.4.1)

常见关闭码可按产生条件记忆。

| 码 | 何时看到 |
| --- | --- |
| 1000 / 1001 | 正常完成 / 端点离开，例如服务停机 |
| 1002 / 1007 | 帧等协议规则出错 / 收到与消息类型不符的数据，例如文本编码无效 |
| 1008 / 1009 | 端点策略拒绝消息 / 消息超过端点可处理的大小 |
| 1011 | 服务端因意外情况无法完成请求 |
| 1005 / 1006 | 本地报告收到无状态码的 Close / 异常断开且未收到 Close |

## 5. 写入速度超过发送速度时怎么办

Node 的 `ws` 可用 `createWebSocketStream()` 转为双工流。通过流发送时，一旦 `write(chunk)` 返回 `false`，这一块数据已经被接受，生产者应暂停**下一次**写入，等 `drain` 再继续。高水位是要求生产者减速的阈值，内存上界还取决于生产者是否遵循信号、每块大小以及其他队列。[Node.js Writable 的 drain 事件](https://nodejs.org/api/stream.html#event-drain) · [ws 的流接口](https://github.com/websockets/ws/blob/8.23.1/doc/ws.md#createwebsocketstreamwebsocket-options)

```sh
node --test --test-name-pattern=lifecycle-drain labs/lifecycle.test.mjs
```

实验将高水位设为 1 字节，使写入动作每次都触及阈值。先写 `a`，返回 `false`，等 `drain` 后再写 `b`，客户端验证两个字节均按消息到达。阈值刻意设小，只用于稳定触发流控分支。直接使用 WebSocket 接口时可观察 `bufferedAmount`，它反映本端待发送字节。对端可能已收下许多消息、仍在缓慢处理。[ws 的 bufferedAmount 定义](https://github.com/websockets/ws/blob/8.23.1/doc/ws.md#websocketbufferedamount)

## 6. 链路很快，页面处理很慢时怎么办

假设页面只展示**最新行情快照**。服务端为每条连接保留两个槽位，一个记录已发送、等待业务确认的序号，另一个保存等待发送的最新快照。客户端仍在处理时，新快照直接覆盖等待槽。收到当前序号的 `seen` 后，才发送等待槽里的最新值。这是本例选择的交付语义。逐笔成交等需要完整历史的业务应保留每条事件，并给慢客户端提供按位置补读的渠道。

```sh
node --test --test-name-pattern=lifecycle-pressure labs/lifecycle.test.mjs
```

实验连续发布 1 至 100。第一条已发送，第 2 至 100 条先后写入同一个等待槽。客户端暂缓确认。客户端发送 `seen 1` 后收到的下一条是 100，再回 `seen 100`。可观察到 `delivered [1, 100] -> both slots free`。把循环上限增大，等待槽的个数仍是一个。本例快照只有数字。真实快照还要限制单条字节数，才能估算每条连接的内存预算。

## 合上笔记自测

1. 刚调用 `close()` 就立即检查连接状态，预期读到哪个值？什么时候才释放会话？回看实验 1 的两次采样。
2. 客户端回 Pong 很快，页面报价却落后 30 秒，应该看哪一类确认？回看实验 2 与 6，分别指出消息在哪一层产生。
3. 一条关闭日志只留下 1006。服务端一定发送过这个码吗？用实验 4 说明本地观测与线上帧的关系。
4. `write()` 返回 `false` 后重发同一个块，会带来什么结果？先预测客户端会读到几条，再对照实验 5 的写入顺序。
