# 反向代理：升级成功后，为什么还会断线？

客户端访问 `127.0.0.1:8766` 的 NGINX，后端只在 `127.0.0.1:8765` 监听。实验用同一个地址完成 HTTP 会话初始化、WebSocket 升级、订单查询，再比较正常关闭与空闲超时。以下 PowerShell 命令使用 Windows 版 NGINX 1.31.10，两个端口都需要空闲。[代理配置](../labs/proxy.conf) · [探测客户端](../labs/proxy-client.mjs) · [复习目录](../README.md)

## 两条相邻连接上的升级

HTTP/1.1 的 `Upgrade` 与 `Connection` 是逐跳头字段。客户端请求升级时，代理需要在**它发往上游的请求**中也设置升级头。配置显式使用 `proxy_http_version 1.1`，把 `$http_upgrade` 传给上游；`map` 根据该字段是否存在给出 `Connection` 的值。普通页面 GET 和握手 GET 因而能复用同一个 `location /`。上游同意升级并返回 101 后，NGINX 开始双向转发数据。[NGINX 官方 WebSocket 代理说明](https://nginx.org/en/docs/http/websocket.html)

### 启动后端和代理

**终端 A** 从项目根目录启动订单服务。应用根据浏览器可见的 Origin 校验握手，所以配置值包含代理端口。只在第一次安装时需要 `npm ci`。

```powershell
npm ci
$env:PORT = '8765'
$env:PUBLIC_ORIGIN = 'http://127.0.0.1:8766'
npm run demo
```

**终端 B** 也从项目根目录开始。以下命令把官方发行包解压到独立的临时目录。日志和 PID 都写在该目录，NGINX 只监听回环地址。[NGINX Windows 官方说明](https://nginx.org/en/docs/windows.html) · [官方下载页](https://nginx.org/en/download.html)

```powershell
$repo = (Get-Location).Path
$lab = Join-Path $env:TEMP ('ws-nginx-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $lab | Out-Null
$zip = Join-Path $lab 'nginx.zip'
curl.exe -fLsS https://nginx.org/download/nginx-1.31.10.zip -o $zip
if ($LASTEXITCODE -ne 0) { throw 'NGINX 下载失败' }
Expand-Archive -LiteralPath $zip -DestinationPath $lab
$nginxDir = Join-Path $lab 'nginx-1.31.10'
Copy-Item -LiteralPath "$repo/labs/proxy.conf" -Destination "$nginxDir/conf/ws-lab.conf"
Set-Location -LiteralPath $nginxDir
.\nginx.exe -t -c conf/ws-lab.conf
if ($LASTEXITCODE -ne 0) { throw '请检查 NGINX 配置' }
Start-Process -FilePath "$nginxDir/nginx.exe" -ArgumentList '-c','conf/ws-lab.conf' -WorkingDirectory $nginxDir -WindowStyle Hidden
```

### 验证握手和第一条业务回复

在终端 B 执行：

```powershell
node "$repo/labs/proxy-client.mjs"
Get-Content logs/ws-access.log -Tail 2
```

探测程序先访问代理的 `/` 取得教学用会话 Cookie，再带它和允许的 Origin 请求 `/orders`。接到服务端的 `ready` 消息后发送 `{"op":"read","orderId":"A-17"}`，校验回复并主动关闭。预期结果如下：

```text
GET / 200 | session cookie received
GET /orders 101
A-17 paid
close 1000

GET / status=200 upstream=200
GET /orders status=101 upstream=101
```

`upstream=101` 表示后端接受了升级，`status=101` 表示代理也向客户端报告了升级。`A-17 paid` 进一步证明双向隧道上的业务收发成功。升级后的请求通常在连接结束时才写入访问日志。也可用浏览器访问 `http://127.0.0.1:8766/` 并复用目录页中的浏览器代码，保持 `location.host` 指向 8766。[NGINX 请求日志](https://nginx.org/en/docs/http/ngx_http_log_module.html#access_log)

## 已经得到 101，数秒后出现 1006

`proxy_read_timeout` 限制代理从上游**两次读取之间**允许的间隔。本实验把它缩短到 5 秒，订单服务在回复后保持静默。第二轮让客户端继续等待，在终端 B 执行：

```powershell
node "$repo/labs/proxy-client.mjs" --idle
Get-Content logs/ws-access.log -Tail 2
Select-String -Path logs/ws-error.log -Pattern 'upstream timed out' | Select-Object -Last 1
```

第二轮仍得到 `A-17 paid`，随后约 5 秒出现 `close 1006`，访问日志仍记 101。1006 是客户端未收到 Close 帧时观察到的本地状态码；代理日志中应同时出现 `upstream timed out` 和 `while proxying upgraded connection`。结合超时设置和这条日志，才能把本次断线定位到代理。部署时应让空闲预算容纳服务端心跳周期及调度延迟；服务端发出的 Ping 也能在上游方向产生流量。[NGINX 的 proxy_read_timeout 定义](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_read_timeout) · [RFC 6455 §7.4.1](https://datatracker.ietf.org/doc/html/rfc6455#section-7.4.1)

## 结束实验

在终端 B 的 NGINX 目录执行以下命令，确认实验进程退出后，可在资源管理器中删除 `$lab` 对应的临时目录。在终端 A 按 Ctrl+C 停止订单服务。两个终端可以直接关闭；若继续复用终端 A，执行 `Remove-Item Env:PUBLIC_ORIGIN, Env:PORT` 可清除本次设置的环境变量。

```powershell
.\nginx.exe -c conf/ws-lab.conf -s quit
Set-Location -LiteralPath $repo
Write-Output $lab
```

**复习题**　浏览器能正常读取首页，订单连接却失败，下一步看哪里？先看握手请求对应的路径、Origin 和上游状态。如果双端都记了 101，再对照最后一次收到上游数据的时间、关闭码和代理错误日志，区分应用主动关闭与读超时。
