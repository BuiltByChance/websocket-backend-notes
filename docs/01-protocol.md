# 从 HTTP 握手到第一条 WebSocket 消息

假设库存服务要把变化主动推给订阅者。排查时先分清三个观察点：HTTP 响应能证明升级成功，帧头能解释线上字节，应用的 `message` 回调能证明收到了完整消息。本章用同一套本地工具分别观察这三层。

从项目根目录执行 `npm ci` 后，可以逐节运行，也可以用 `node --test labs/protocol.test.mjs` 一次跑完。除了 P3 直接读取标准中的字节样例，其余实验均建立真实的回环连接。[实验源码](../labs/protocol.test.mjs) · [复习目录](../README.md)

## P1 · 如何确认 HTTP/1.1 已经切换协议？

客户端向目标路径发出带 `Host` 的 HTTP/1.1 GET，请求头中的 `Upgrade: websocket` 表明目标协议，`Connection: Upgrade` 指示本跳处理升级。`Sec-WebSocket-Version: 13` 是协议版本。服务端同意后返回 101 和相应的升级头，后续在这条连接上交换 WebSocket 帧。若网关返回 200 和一段 HTML，排查路径和代理转发比检查消息 JSON 更有意义。[RFC 6455 §4.1 客户端握手](https://datatracker.ietf.org/doc/html/rfc6455#section-4.1) · [§4.2.2 服务端响应](https://datatracker.ietf.org/doc/html/rfc6455#section-4.2.2)

客户端每次生成 16 个随机字节，Base64 编码后放进 `Sec-WebSocket-Key`。服务端把**头字段中的 Base64 文本**与标准规定的 GUID 拼接，对所得 ASCII 字节做 SHA-1，再把摘要编码为 Base64，作为 `Sec-WebSocket-Accept` 返回。验证这个值能把升级响应与本次请求关联起来。用户身份和访问权限需要由应用另行验证。[RFC 6455 §1.3 握手示例](https://datatracker.ietf.org/doc/html/rfc6455#section-1.3) · [§10.5 客户端认证](https://datatracker.ietf.org/doc/html/rfc6455#section-10.5)

```sh
node --test --test-name-pattern=P1 labs/protocol.test.mjs
```

实验读取服务端真正收到的 `request.headers` 和客户端收到的升级响应，独立重算 Accept。预期看到 `GET /events HTTP/1.1 → 101 | keyBytes=16 | acceptMatches=true`。重运行时 Key 会变化，验证结果应始终为真。

## P2 · 业务协议版本和压缩如何分别协商？

用 `Sec-WebSocket-Protocol` 给**业务消息约定**命名。例如事件服务升级消息字段后，可以让客户端同时提议 `events.v1` 和 `events.v2`，服务端从提议中选择一个并回写。两端随后按选定版本解释载荷。`Sec-WebSocket-Extensions` 用于协商帧处理能力，如 `permessage-deflate`。应用可以在同一个业务版本下使用不同的压缩设置。[RFC 6455 §1.9 子协议](https://datatracker.ietf.org/doc/html/rfc6455#section-1.9) · [§9.1 扩展协商](https://datatracker.ietf.org/doc/html/rfc6455#section-9.1)

`permessage-deflate` 逐消息生效。协商成功后，发送方可选择压缩某条数据消息，在它的第一帧上设置 RSV1；接收方解压后再交付载荷。压缩会占用 CPU 和内存，是否值得开启要结合真实载荷、并发连接数和延迟来衡量。[RFC 7692 §6 压缩消息的帧标记](https://datatracker.ietf.org/doc/html/rfc7692#section-6) · [ws 官方压缩说明](https://github.com/websockets/ws#websocket-compression)

```sh
node --test --test-name-pattern=P2 labs/protocol.test.mjs
```

客户端两轮都提议两个版本和压缩，服务端两轮都选 v2，只改变是否允许压缩。服务端随后发送同一段重复文本。预期看到两行 `protocol=events.v2`，第一行 `RSV1=0`，第二行 `RSV1=1`，两行均为 `decodedBytes=3328`。这里从接收端的 socket 取首帧第一个字节检查 RSV1，再从 `message` 回调核对全文。该数字是解压后交付的字节数。

## P3 · 怎样从帧头读出方向、类型和长度？

| 按线上顺序 | 读法 |
| --- | --- |
| 第一个字节 | 最高位 FIN 表示消息是否在此帧结束。随后三位是 RSV1–3，由扩展定义，未协商相应用途时为 0。低四位是 opcode。 |
| 第二个字节 | 最高位 MASK 指示有无掩码。低七位为 0–125 时直接给出载荷字节数；126 和 127 分别表示接下来用 2 或 8 字节表示长度，采用网络字节序，8 字节长度的最高位为 0。 |
| 掩码键与载荷 | MASK 为 1 时，扩展长度之后有四字节掩码键，再跟载荷。长度字段不计掩码键。 |

客户端发往服务端的每一帧都使用新的、不可预测的四字节掩码键，服务端发往客户端的帧不带掩码。掩码键随帧明文携带，用于降低特定中间设备误解线上数据的风险。传输机密性依靠 TLS，即 `wss://` 的安全传输。[RFC 6455 §5.2 帧布局](https://datatracker.ietf.org/doc/html/rfc6455#section-5.2) · [§5.3 掩码算法](https://datatracker.ietf.org/doc/html/rfc6455#section-5.3) · [§10.3 掩码设计动机](https://datatracker.ietf.org/doc/html/rfc6455#section-10.3)

```sh
node --test --test-name-pattern=P3 labs/protocol.test.mjs
```

先试着解读 `81 85 37 fa 21 3d 7f 9f 4d 51 58`。前两字节给出 `FIN=1 | opcode=1 | MASK=1 | length=5`。取四字节掩码键，对随后五个字节依次循环异或。首字节 `0x7f ^ 0x37 = 0x48` 即 H，最终输出 `text=Hello`。测试中的固定掩码仅用于重读同一份标准样例。[RFC 6455 §5.7 帧样例](https://datatracker.ietf.org/doc/html/rfc6455#section-5.7)

## P4 · 谁能先发送？怎样区分文本和二进制？

握手后两端均可主动发送。文本消息（opcode 1）在重组后必须是合法 UTF-8；二进制消息（opcode 2）的字节含义由业务定义。`ws` 的 `message(data, isBinary)` 可以用 Buffer 承载文本，应用要按 `isBinary` 选择解码路径。若业务使用 JSON，应在文本解码后再解析和校验结构。[RFC 6455 §5.6 数据帧](https://datatracker.ietf.org/doc/html/rfc6455#section-5.6) · [ws 的 message 事件](https://github.com/websockets/ws/blob/master/doc/ws.md#event-message)

```sh
node --test --test-name-pattern=P4 labs/protocol.test.mjs
```

本例中，客户端未发送业务请求，服务端已经推送 `订阅已建立`。随后客户端发回两个原始字节 `00 ff`。两端的类型标记依次是 `false` 和 `true`；观察 `ff` 仍保持原值，可以确认接收路径保留了二进制数据。

## P5 · 消息还没收齐，为什么对端能回 Pong？

TCP 提供有序字节流，一次 socket 读取的长度受缓冲和调度影响。WebSocket 在字节流上定义帧，又允许一条消息跨多个帧。首个数据帧携带文本或二进制 opcode；后续延续帧的 opcode 为 0，最后一帧 FIN 为 1。应用按完整消息处理，使业务逻辑不依赖分片策略。[RFC 6455 §5.4 分片](https://datatracker.ietf.org/doc/html/rfc6455#section-5.4)

控制帧可穿插于数据消息的分片之间，包括 Close (8)、Ping (9)、Pong (10)。每个控制帧必须 FIN=1，载荷最多 125 字节。连接仍然打开时，收到 Ping 应回 Pong，响应携带相同的应用数据。因此传输层仍有响应和业务消息已处理成功是两个独立观察结果。[RFC 6455 §5.5 控制帧](https://datatracker.ietf.org/doc/html/rfc6455#section-5.5)

```sh
node --test --test-name-pattern=P5 labs/protocol.test.mjs
```

服务端用 `send('库存', { fin: false })` 开始一条消息，发送载荷为 `tick` 的 Ping，**等收到 Pong 后**才发送最后一片 `已更新`。客户端的 ws 库自动响应 Ping。预期 `pong=tick | messagesBeforeFinal=0 | complete=库存已更新`。如果在业务层把每一个分片当成一条库存事件，同一个更新就会被拆成两个无意义的动作。

## 合上笔记后自测

1. 只有 `101`，能否证明用户有权订阅库存？用 P1 指出 Accept 的输入，并说出还要在哪一层检查权限。
2. 两次收到的文本完全相同，能否判断压缩是否生效？用 P2 找出能够区分两次传输的标志。
3. 如果收到 `81 05` 开头的帧，它携带掩码吗？按 P3 的位布局判断它在基础协议中的发送方向。
4. 如果订阅者已响应 Ping，却一直没有库存更新回调，除业务停更以外，P5 展示了哪一种协议层解释？
