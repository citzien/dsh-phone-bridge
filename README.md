# dsh-phone-bridge — DSH 手机批准桥

把 DSH（DeepSeek Harness）运行中产生的 **审批请求**（如沙箱升级、危险操作授权）和 **提问/选择**（`ask_user_question`）推送到你的手机，并在手机上用一个极简网页完成 **批准 / 拒绝 / 选择选项**。

> 架构：本程序是 DSH 的**旁路客户端**——像第二个浏览器标签页一样走 DSH 自带的 HTTP API（`GET /api/events.mux` 订阅事件、`POST /api/respond` 回传决策），**零侵入宿主**，与桌面 GUI 同时可用、先到先得、互不冲突。

```
DSH 宿主 (127.0.0.1:3080)
   │  approval/requested、question/requested（事件帧）
   ▼
dsh-phone-bridge ──► 推送（ntfy / bark / Server酱 / 企业微信）
   │                    │
   │                    ▼ 手机收到通知（可点击）
   ▼                    │
手机批准页（一次性令牌链接）──► POST /a/<token> ──► POST /api/respond ──► DSH 生效
```

## 快速开始

需要 Node.js ≥ 18（v24 已内置 fetch，无需 npm 安装）。

```powershell
cd dsh-phone-bridge
node bridge.mjs
```

首次运行自动生成 `config.json`（含随机的访问密钥 `accessKey` 与 ntfy 主题），并在控制台打印手机访问地址，例如：

```
 手机访问地址   http://192.168.1.100:3377/?k=9f2c...
```

在**同一局域网**的手机浏览器打开该地址即可看到待处理的审批/提问（页面每 5 秒自动刷新）。

> 桥默认监听 `0.0.0.0:3377`（局域网可访问），靠 `accessKey` 门禁保护。若手机打不开，请在 Windows 防火墙中放行 3377 端口（专用网络）。

## 自测

`node e2e-test.mjs`：轮询桥的待处理条目并自动用第一个选项应答，用于验证「DSH → 桥 → 应答 → DSH」全链路（配合任意一条真实提问/审批使用）。

## 让手机在任意网络（不在家/不在同一 Wi-Fi）也能访问

手机上打开的地址必须能路由到运行 bridge 的电脑。推荐 **Tailscale**（免费、免公网 IP、自动加密）：

1. 电脑装 [Tailscale](https://tailscale.com/download)，手机（Android/iOS）装同一个账号。
2. 手机能 ping 通电脑的 Tailscale IP（形如 `100.x.x.x`）。
3. 把 `config.json` 里的 `publicBaseUrl` 改为 `http://<电脑的TailscaleIP>:3377`，重启 bridge。
4. 之后推送通知里的链接就是这个地址，点开即用。

> 其它选择：frp / cloudflared / 路由器端口映射（需公网 IP 或内网穿透服务）。`web.host` 默认 `"0.0.0.0"`，如需只允许本机访问可改回 `"127.0.0.1"`。

## 推送通道（选一个，改 `config.json` 的 `push.channel`）

| channel | 说明 | 配置 |
|---|---|---|
| `ntfy`（默认） | Android/iOS 都有 App，无需注册，通知可点击直达批准页。**发布走 ntfy 根路径 + body 内 topic**（ntfy.sh 实测只有这种形式会解析 title/click 字段） | `push.ntfy.topic` 已自动生成；也可自建服务改 `push.ntfy.url` |
| `bark` | iOS 专用，通知可点击 | `push.bark.url` = `https://api.day.app/<你的key>` |
| `serverchan` | **微信路径**：Server酱 Turbo 通过微信服务号推送到微信 | `push.serverchan.sendKey`（sctp 密钥） |
| `wecom` | **微信路径**：企业微信群机器人 webhook 推送到企业微信 | `push.wecom.webhookUrl`（群机器人 Webhook 地址） |

> 微信合规说明：个人微信号自动化（wechaty 等）封号风险高，**不建议**。`serverchan`/`wecom` 是官方通道——微信收到「DSH 需要批准」通知，点链接在网页上批准，全程合规。

## 安全说明

- `config.json`（含访问密钥、ntfy 主题、本机 IP）**已被 .gitignore 排除，绝不入库**；公开仓库里只有代码与 `config.example.json`（空密钥模板）。
- 每个审批/提问对应**一次性令牌**链接，处理完立即失效。
- 所有页面/接口都要求 `k` 访问密钥（首次运行自动生成，保存在 `config.json`）。
- 建议配合 Tailscale 使用（设备间 mTLS 加密），不要把端口裸奔到公网；如需公网访问请务必套 HTTPS。
- 决策记录走 DSH 自带的审计日志（`approval/asked` + `approval/decided`），手机端每次处理在 bridge 控制台与 `bridge.log` 都有留痕。

## 开机自启（Windows）

把 `start-bridge.vbs` 放进你的**用户启动文件夹**（`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\`），**登录 Windows 即自动运行**。该脚本以隐藏窗口启动 `bridge.mjs`，且带崩溃自动重启循环（5 秒后拉起）。

- 手动停止：删除启动文件夹里的 `dsh-phone-bridge.vbs` 后重启；或结束监听 3377 端口的 node 进程（`taskkill /f /im node.exe` 会误伤其它 node 进程，不建议）。
- 也可用计划任务替代：
  ```powershell
  schtasks /create /tn "DSH Phone Bridge" /sc onlogon /rl LIMITED /tr "C:\Windows\System32\wscript.exe <repo绝对路径>\start-bridge.vbs" /f
  ```
- 想改 node 路径：编辑 `start-bridge.vbs` 与启动文件夹副本。

## 测试推送

批准页底部有「📤 发送测试推送」按钮；也可直接访问 `http://<桥地址>:3377/test?k=<accessKey>`。发送成功后手机（已订阅推送通道）会收到可点击的通知。

## 运维

- 健康检查：`GET http://127.0.0.1:3377/healthz`
- 日志：控制台 + `bridge.log`
- 事件流断开会自动指数退避重连；重连后宿主会重放仍未处理的审批/提问，bridge 会再次提醒。
- 保留时长：`ttlMinutes`（默认 1440 分钟）后条目自动清理。

## 常见问题

- **`未授权`**：访问链接丢了 `?k=...`，或 `config.json` 被重置过。用控制台打印的完整地址。
- **推送了但点链接打不开**：`publicBaseUrl` 还是 `127.0.0.1`，改成手机可达地址（见上）。
- **审批在电脑上已经点了**：手机再点会显示「该请求已被其他端处理」，属正常（先到先得）。
