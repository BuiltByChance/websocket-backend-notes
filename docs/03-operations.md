# 接入订单服务：TLS、鉴权与停服

用户在浏览器里打开订单页，要读取自己的订单 A-17。沿请求路径有四个可以分别验证的结果：TLS 确认服务端身份，HTTP 握手把会话交给服务端，业务处理器检查这笔订单的读权限，最后客户端和服务端各自记录连接如何结束。先预测**哪一步**会拒绝请求，再运行对应实验。

本章的订单服务只监听回环地址。访问首页就会取得同一个演示身份的随机会话 Cookie，重启即失效。这个设计省去登录界面，让实验能单独改变来源、会话、订单号和消息大小。代码入口见[订单服务](../demo/orders.mjs)、[接入与停服实验](../labs/operations.test.mjs)和 [TLS 实验](../labs/tls.test.mjs)。

## 1. WSS 怎样验证对端

`wss://` 在 WebSocket 握手前先建立 TLS。客户端按自己的信任配置校验证书链，并核对证书的身份是否匹配目标主机。只要 TLS 校验失败，应用就收不到 WebSocket 消息。若在边缘代理终止 TLS，则代理到应用是另一段链路，应单独判断其传输保护。[RFC 6455 §4.1](https://datatracker.ietf.org/doc/html/rfc6455#section-4.1) · [Node.js TLS 客户端校验](https://nodejs.org/api/tls.html#tlscheckserveridentityhostname-cert)

实验需要 OpenSSL 3。已将 `openssl` 加入 PATH 时，直接运行下面的命令。脚本生成仅一天有效、SAN 包含 `127.0.0.1` 的自签证书，在临时目录使用并清理密钥。证书信任只传给一个客户端实例。[OpenSSL req 文档](https://docs.openssl.org/3.0/man1/openssl-req/)

```sh
node --test labs/tls.test.mjs
```

Windows 若使用 Git for Windows 随附的 OpenSSL，可以先在 PowerShell 中指定其位置，再运行上面的命令。

```powershell
$gitRoot = Split-Path (Split-Path (Get-Command git.exe).Source)
$env:OPENSSL_BIN = Join-Path $gitRoot 'usr/bin/openssl.exe'
& $env:OPENSSL_BIN version
```

| 实验条件 | 能观察到的结果 |
| --- | --- |
| 客户端使用默认信任库 | `DEPTH_ZERO_SELF_SIGNED_CERT`，握手停在 TLS |
| 客户端信任演示证书，验证的服务名改为 `different.example` | `ERR_TLS_CERT_ALTNAME_INVALID` |
| 客户端信任证书，以证书中的 IP 连接 | 成功进入 WebSocket 并收到 `secure` |

## 2. 在升级前检查 Origin 和会话

浏览器构造器接收 URL 和可选子协议。浏览器负责附上适用的 Cookie，并为握手生成 Origin；页面脚本没有设置任意握手头的参数。对使用 Cookie 的浏览器端点，服务端要按允许列表精确检查页面来源，再验证会话。外部客户端可以自行设置 Origin，服务端确认用户身份仍要依靠有效的凭证。[WHATWG 握手算法](https://websockets.spec.whatwg.org/#opening-handshake) · [RFC 6455 §10.2 Origin](https://datatracker.ietf.org/doc/html/rfc6455#section-10.2) · [ws 官方会话验证示例](https://github.com/websockets/ws#client-authentication)

```sh
node --test --test-name-pattern=origin-session labs/operations.test.mjs
```

先通过 GET / 取得 HttpOnly 会话 Cookie。带着它从未列入允许列表的来源连接，服务端返回 **403**；使用允许的来源但省略 Cookie，得到 **401**。两者都是升级前的 HTTP 响应。两项检查均通过后，服务端才切换协议并发出 `{"type":"ready"}`。这里的 Node 客户端能断言具体的 HTTP 拒绝状态；浏览器页面的 `error` 事件通常只报告连接失败，定位详情要结合开发者工具与服务端日志。[WHATWG 失败反馈](https://websockets.spec.whatwg.org/#feedback-from-the-protocol)

## 3. 已经通过握手的用户可以读哪一笔订单

同一条连接能承载多次不同操作。授权应落在每次读取、发布或订阅对应的资源上。若会话允许中途登出、撤销或过期，还需让活跃连接感知该变化。对文本命令，先限制消息大小，再解析 JSON、验证结构，最后执行与当前身份对应的操作。[OWASP WebSocket 消息授权与输入校验](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html) · [ws 接收大小配置](https://github.com/websockets/ws/blob/8.23.1/doc/ws.md#new-websocketserveroptions-callback)

```sh
node --test --test-name-pattern=order-acl labs/operations.test.mjs
node --test --test-name-pattern=payload-limit labs/operations.test.mjs
```

| 输入 | 预期结果 | 负责判断的位置 |
| --- | --- | --- |
| `{"op":"read","orderId":"A-17"}` | 回复订单状态 `paid` | 当前身份可读的订单集合 |
| 同一连接把订单号改成 `B-42` | 回复业务错误 `forbidden`，连接可继续发命令 | 逐条消息授权 |
| 再发送 `{}` | 收到 Close 1008 | 本例约定非法命令终止会话 |
| 在新的连接发送 1025 个 ASCII 字符 | 客户端收到 Close 1009，服务端记录 `WS_ERR_UNSUPPORTED_MESSAGE_LENGTH` | 库执行本例 1024 字节的消息上限 |

## 4. 停服时怎样知道连接已经排空

空闲 WebSocket 也会占用连接。滚动发布要先停止接收新连接，让旧连接收到 1001（端点离开），给关闭握手留出时间，超过截止时间再释放剩余连接。Node HTTP 服务与已经升级的 socket 有各自的关闭过程；应用要跟踪两边何时结束。[RFC 6455 §7.4.1](https://datatracker.ietf.org/doc/html/rfc6455#section-7.4.1) · [ws 服务端 close](https://github.com/websockets/ws/blob/8.23.1/doc/ws.md#serverclosecallback) · [Node HTTP 连接关闭行为](https://nodejs.org/api/http.html#servercloseallconnections)

```sh
node --test --test-name-pattern="^drain" labs/operations.test.mjs
```

建立一条连接，记录服务端活动连接数为 1，然后调用和演示服务相同的停服函数。客户端收到 1001；服务端完成关闭后累计接入数仍为 1，活动连接数变为 0。这两个计数分别回答“接待过多少连接”和“此刻持有多少连接”。实验将关闭宽限期设为 1 秒，便于本机观察。

## 5. HTTP/2 为什么看不到 101

先确认在观察哪一跳、哪一种 HTTP 版本。HTTP/1.1 使用 Upgrade 和 101。HTTP/2 先由服务端通过 SETTINGS 声明支持 Extended CONNECT，客户端再在一条流上发送 `:method=CONNECT`、`:protocol=websocket`、目标路径及版本。接受时响应 2xx，该流此后承载 WebSocket 帧，其他流仍能复用底层连接。这一握手省去了 HTTP/1.1 的 Key/Accept 交换。[RFC 8441 §4–5](https://datatracker.ietf.org/doc/html/rfc8441#section-4) · [Node HTTP/2 Extended CONNECT](https://nodejs.org/api/http2.html#the-extended-connect-protocol)

```sh
node --test --test-name-pattern=h2-connect labs/operations.test.mjs
```

在本机明文 HTTP/2 连接上，客户端等待实际收到的 `enableConnectProtocol=true`，服务端观察 CONNECT 头，客户端断言返回 **200**。本实验在握手后结束流。想核对 HTTP/1.1 的对应字段，可重跑第一章的 P1。扩展阅读：HTTP/3 对 Extended CONNECT 的适配见 [RFC 9220 §3](https://datatracker.ietf.org/doc/html/rfc9220#section-3)。

## 合上笔记自测

1. 同事看到了 403，怀疑服务端发送了错误的关闭帧。运行 `origin-session`，指出哪个事件之前就已经失败。
2. 同一个用户读第一笔订单成功，读第二笔得到 `forbidden`。运行 `order-acl`，指出哪一个请求字段改变了，连接是否需要重新建立。
3. 滚动发布时“累计接入”一直大于零，如何判断能否退出？用 `drain` 找出应该观察的计数和客户端收到的关闭码。

[返回复习目录](../README.md)
