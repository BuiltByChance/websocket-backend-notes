# 业务消息的重连、确认与跨实例投递

用户给购物车加了两件商品，页面刚发完消息就断网。页面知道连接已断，库存服务却可能已经提交。再建一条 WebSocket 连接只解决今后的收发；恢复上一次操作，需要双方对消息含义和进度有共同约定。

| 后端需要回答的问题 | 可作为证据的信号 | 本章实验 |
| --- | --- | --- |
| 何时适合再次拨号？ | 关闭原因、重试次数和随机退避时间 | `backoff` |
| 离线期间错过了哪些事件？ | 每条事件流已连续应用的最后一个序号 | `resume` |
| 重试的修改是否已生效？ | 与业务修改一起提交的请求 ID 和结果 | `ack` |
| 在线用户连在哪台实例上？ | 每台网关的本地连接集合，以及实例间的分发通道 | `fanout` |

代码在 [delivery.test.mjs](../labs/delivery.test.mjs)。以下命令均从项目根目录运行。退避实验只计算延迟，其余实验使用真实的回环 WebSocket 连接。

## 1. 异常断开后，重试间隔怎样增长？

一次发布或网络切换可能让许多客户端同时掉线。RFC 6455 建议第一次重连随机等待，再对连续失败的尝试逐步增加等待时间。规范给出的初始随机范围 0 到 5 秒只是示例。这个实验采用全抖动（full jitter），第 `n` 次重试的上限为 `min(8000, 500 × 2ⁿ)` 毫秒，`n` 从 0 开始，在零与上限之间独立均匀取样。增长的是上限，相邻两次实际等待可以缩短。[RFC 6455 §7.2.3](https://datatracker.ietf.org/doc/html/rfc6455#section-7.2.3) · [AWS Architecture Blog 的退避算法对比](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)

```sh
node --test --test-name-pattern="^backoff" labs/delivery.test.mjs
```

**观察**　把随机函数固定为 `0.5`，六次延迟依次为 `250, 500, 1000, 2000, 4000, 4000` 毫秒。在同一轮改用 `0.25` 和 `0.75`，两个客户端分别等 2 秒和 6 秒。实际调用省略随机函数，使用 `Math.random`。应用可在登录失效时先刷新凭证，在用户主动退出时取消待执行的重试，在连接稳定并完成状态恢复后重置计数。

## 2. 按游标补发，按快照恢复

设每笔订单有一条事件流。写入端为同一条流生成连续递增的 `seq`。读端保存订单状态以及最后一个**连续应用**的序号。重连时出示 `after`，服务端从保留的日志中读取序号大于它的事件。这样，即便新连接落在另一台网关，也可以从共享存储恢复。这里的游标、快照和重放策略均由应用定义；RFC 定义的 WebSocket 接口传递消息，业务元数据可放在消息载荷中。[RFC 6455 §1.2](https://datatracker.ietf.org/doc/html/rfc6455#section-1.2) · [Redis Streams 的追加日志与范围读取](https://redis.io/docs/latest/develop/data-types/streams/)

```sh
node --test --test-name-pattern="^resume" labs/delivery.test.mjs
```

| 步骤 | 实验输入 | 观测结果 |
| --- | --- | --- |
| 首次同步 | 请求 `{"after":0}`，日志里只有事件 1 | 本地状态变为 `created@1` |
| 客户端断开 | 强制断开第一条连接，日志追加 `paid@2` 与 `shipped@3` | 客户端收到本地关闭码 1006 |
| 重连 | 在新连接请求 `{"after":1}` | 返回事件 2、3，按顺序应用得到 `shipped@3` |
| 重复或过期 | 再次应用同一页；随后裁剪事件 1、2，模拟旧客户端请求 `after=1` | 本地跳过已应用的事件；服务端对旧游标返回带版本 3 的完整快照 |

客户端若从 1 直接收到 3，必须先补齐 2，或取能覆盖该缺口的快照。把“看到的最大值 3”直接写成游标，下次请求 `after=3` 就会永久跳过 2。本例状态只有一个字段，所以最新事件同时包含构造快照的全部数据。对于只携带增量的事件，应读取同一版本的完整业务状态。落盘时把状态和游标一起提交，让下次启动能够从一致的版本继续。实验使用内存日志，覆盖的是跨连接恢复，进程重启会清空数据。

## 3. 确认丢失时，怎样避免执行两次？

`ws.send(data, callback)` 的成功回调说明库完成了本地写出。要知道对端的业务修改何时提交，双方还需约定应用层 ACK。实验令客户端为一次“增加两件商品”的操作生成 `requestId`，并在原样重试时复用它。服务端保存请求参数和首次提交的结果。相同 ID、相同参数返回旧结果；相同 ID 携带不同参数则返回冲突。[ws 的 send API](https://github.com/websockets/ws/blob/master/doc/ws.md#websocketsenddata-options-callback) · [Amazon Builders’ Library 关于幂等请求 ID 的设计](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/)

```sh
node --test --test-name-pattern="^ack" labs/delivery.test.mjs
```

**观察**　服务端先把购物车数量从 0 改为 2，记录回执，然后在发 ACK 前强制断线。客户端看到 1006，重新连接，以同一个 `cart-change-42` 再发一次。服务端返回首次的 `{"type":"ack","requestId":"cart-change-42","units":2}`。同一 ID 若把数量改成 7，服务器返回 `request_id_conflict`；最后购物车中仍有两件。

实验固定一个用户、一笔订单，回执保存在同一进程。部署到多实例时，应把幂等键限定在已认证的主体和操作范围内，通过唯一约束处理并发重试，并在同一事务中写业务结果和回执。回执的保留时间至少覆盖双方约定的重试窗口。这样，客户端即使重复发送，窗口内的重复请求也只产生一次数据库修改。数据库之外的扣款等副作用，还需要下游接受同一幂等键或提供独立的对账机制。[Amazon Builders’ Library 关于原子提交与迟到请求](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/)

## 4. 多实例扇出，顺序在哪一层确定？

网关 A 的连接集合只能找到连在 A 上的客户端。要把同一笔订单的更新送到网关 B 的在线用户，发布者把事件交给共享通道，A、B 分别订阅，再向各自的连接发送。连接内按发送顺序接收，无法补回订阅前错过的发布，也无法纠正不同生产者发布前已出现的业务版本倒序。以 Redis 为例，Pub/Sub 对在线订阅者按发布顺序分发，采用至多一次交付语义；需要回放的系统可以另外保存日志。[RFC 6455 §1.2](https://datatracker.ietf.org/doc/html/rfc6455#section-1.2) · [Redis Pub/Sub 的顺序和投递语义](https://redis.io/docs/latest/develop/pubsub/#delivery-semantics)

```sh
node --test --test-name-pattern="^fanout" labs/delivery.test.mjs
```

**观察**　两台网关监听不同的本地端口。A 的客户端发布版本 1，随后 B 的客户端上线。A 再依次发布版本 3、2，B 的客户端收到 `[3, 2]`，准确反映实际发布顺序。从游标 0 应用 3 时，`applyEvents` 报出 `gap after 0`。实验用同一进程内的 `EventEmitter` 连接两个真实 WebSocket 服务，便于观察在线分发，不依赖 Redis。

接入持久化日志时，还要处理“刚读完历史、尚未订阅在线通知”这段空隙。一种做法是把在线通知只当作唤醒信号，每次从已提交的游标继续读取有序日志，订阅就绪后先读一次，并周期性补读。即使通知丢失，下一次读取仍从原游标开始。版本需要按业务流分配；只关心某笔订单的读者可以使用该订单的序号，不能拿另一笔订单的进度做去重。

## 合上笔记自测

1. 用户掉线重连后拿到了 101 响应，能从中推出上一条购物车命令已执行吗？用 `ack` 找出客户端看到的证据与服务端实际状态。
2. 保存的游标是 1，服务端只保留事件 3。继续传 3 需要满足什么条件？在 `resume` 的输出中区分增量事件与完整快照。
3. B 看见订单版本 3 后又收到 2，可能是哪一段顺序发生了变化？对照 `fanout`，分别写出业务产生顺序、总线发布顺序和客户端接收顺序。

[返回复习索引](../README.md)
