# dsh-phone-bridge 📱🔔

**DSH 手机批准桥** — 把 DeepSeek Harness 运行中产生的**审批请求**与**提问/选择**推送到手机，在手机上用一个极简网页完成 **批准 / 拒绝 / 选择选项**，人不用一直守在电脑前。

> A side-channel mobile approval bridge for [DSH (DeepSeek Harness)](https://github.com/deepseek-ai): it pushes approval requests & `ask_user_question` prompts to your phone and lets you approve, reject, or pick options from a lightweight mobile page — no need to watch the desktop. **Zero npm dependencies, Node ≥ 18.**

[![Node](https://img.shields.io/badge/node-%3E%3D18-green)](https://nodejs.org) [![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

---

## ✨ 特性 Features

- **零侵入**：旁路客户端，像"第二个浏览器标签页"一样走 DSH 自带的 HTTP API，不改宿主任何代码
- **先到先得**：与桌面 GUI 同时可用、互不冲突；谁先处理谁生效，决策进 DSH 审计日志
- **手机批准页**：极简移动端网页，一键批准 / 拒绝 / 选择，**一次性令牌**链接防重放
- **主动推送**：审批/提问一到就推手机（ntfy / bark / Server酱 / 企业微信），通知可直接点击直达
- **开箱即用**：零 npm 依赖（Node ≥ 18 内置 fetch），首次运行自动生成配置
- **稳**：事件流断线自动重连、宿主重放补齐、崩溃自愈（配合 `start-bridge.vbs`）

## 🔧 工作原理 How it works

```
DSH 宿主 (127.0.0.1:3080)
   │  approval/requested、question/requested（WebSocket 事件帧）
   ▼
dsh-phone-bridge ──► 推送（ntfy / bark / Server酱 / 企业微信）
   │                    │
   │                    ▼ 手机收到通知（可点击直达）
   ▼                    │
手机批准页（一次性令牌链接）──► POST /a/<token> ──► POST /api/respond ──► DSH 生效
```

桥订阅 DSH 的 `GET /api/events.mux`（WebSocket）事件流，收到 `approval/requested` / `question/requested` 帧后创建一次性令牌条目并推送；手机端决策通过 DSH 官方 `POST /api/respond` 回传（与浏览器客户端同一条路径），**无需修改 DSH 本身**。

## 🚀 快速开始 Quick start

要求：**Node.js ≥ 18**（无需 `npm install`）。

```bash
git clone https://github.com/citzien/dsh-phone-bridge.git
cd dsh-phone-bridge
node bridge.mjs
```

首次运行自动生成 `config.json`（含随机访问密钥 `accessKey` 与 ntfy 主题），并打印手机访问地址：

```
 手机访问地址   http://192.168.1.100:3377/?k=9f2c...
```

**同一局域网**内，手机浏览器打开该地址即可看到待处理的审批/提问（页面每 5 秒自动刷新）。

> 桥默认监听 `0.0.0.0:3377`，靠 `accessKey` 门禁保护。手机打不开时，请在 Windows 防火墙放行 3377 端口（专用网络）。

### 配置 config.json（示例见 `config.example.json`）

| 字段 | 说明 |
|---|---|
| `dsh.baseUrl` | DSH Web 服务地址，默认 `http://127.0.0.1:3080` |
| `web.host` / `web.port` | 批准页监听地址，默认 `0.0.0.0:3377` |
| `web.publicBaseUrl` | 手机可达的对外地址（推送链接用），同一 Wi-Fi 填 `http://<电脑IP>:3377` |
| `web.accessKey` | 访问密钥（页面与接口门禁），首次运行自动生成 |
| `push.channels` | 推送通道数组：`ntfy` / `bark` / `serverchan` / `wecom`，可同时启用多个（如 `["serverchan","ntfy"]`） |
| `ttlMinutes` | 条目保留时长，默认 1440 分钟 |

## 🌍 让手机在任意网络也能访问

手机上打开的地址必须能路由到运行桥的电脑。推荐 **Tailscale**（免费、免公网 IP、自动加密）：

1. 电脑装 [Tailscale](https://tailscale.com/download)，手机（Android/iOS）登录同一账号；
2. 手机能访问电脑的 Tailscale IP（形如 `100.x.x.x`）；
3. 把 `config.json` 的 `publicBaseUrl` 改为 `http://<电脑TailscaleIP>:3377`，重启桥；
4. 之后推送通知里的链接就是这个地址，点开即用。

> 其它选择：frp / cloudflared / 路由器端口映射（需公网 IP 或内网穿透）。`web.host` 默认 `"0.0.0.0"`，只想本机访问可改回 `"127.0.0.1"`。

## 📨 推送通道 Push channels

改 `config.json` 的 `push.channels`（数组，**可同时启用多个、互不干扰**)；每个通道失败只记录日志、不影响其它通道。四个可选项：

| channel | 说明 | 所需配置 |
|---|---|---|
| `ntfy`（默认） | Android/iOS 都有 App，无需注册，通知可点击直达批准页 | `push.ntfy.topic` 自动生成；可自建服务改 `push.ntfy.url` |
| `bark` | iOS 专用，通知可点击 | `push.bark.url` = `https://api.day.app/<你的key>` |
| `serverchan` | **微信路径**：Server酱 Turbo 经微信服务号推送 | `push.serverchan.sendKey`（sctp 密钥） |
| `wecom` | **微信路径**：企业微信群机器人 webhook | `push.wecom.webhookUrl`（群机器人 Webhook） |

> 💡 关于 ntfy：发布走 **ntfy 根路径 + body 内 topic** 的形式（实测 ntfy.sh 只有这种形式会解析 `title`/`click` 字段，URL 带 topic 时正文会被当纯文本），这样通知才有标题、点按才能跳转。
>
> 💡 微信合规提示：个人微信号自动化（wechaty 等）封号风险高，**不建议**；`serverchan` / `wecom` 是官方通道——微信收到「DSH 需要批准」通知，点链接在网页上批准，全程合规。

## 🔒 安全说明 Security

- `config.json`（访问密钥、ntfy 主题、本机 IP）**已被 `.gitignore` 排除，绝不入库**；仓库里只有代码与 `config.example.json`（空密钥模板）。
- 每个审批/提问对应**一次性令牌**链接，处理完立即失效，防重放。
- 所有页面与接口都要求 `k` 访问密钥（首次运行自动生成）。
- 建议配合 Tailscale（设备间 mTLS 加密）使用，不要裸奔到公网；确需公网访问请套 HTTPS。
- 决策走 DSH 审计日志（`approval/asked` + `approval/decided`），桥侧控制台与 `bridge.log` 同步留痕。

## 🪟 开机自启（Windows）

把 `start-bridge.vbs` 放进**用户启动文件夹**（`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\`），**登录 Windows 即自动运行**。脚本以隐藏窗口启动 `bridge.mjs`，并带**崩溃自愈循环**（进程退出 5 秒后自动拉起）。

- 停止自启：删除启动文件夹里的 `dsh-phone-bridge.vbs` 后重启；
- 也可用计划任务替代：
  ```powershell
  schtasks /create /tn "DSH Phone Bridge" /sc onlogon /rl LIMITED /tr "C:\Windows\System32\wscript.exe <仓库绝对路径>\start-bridge.vbs" /f
  ```
- 修改 node 路径：编辑 `start-bridge.vbs` 与启动文件夹副本。

## 🧪 自测 Self-test

```bash
node e2e-test.mjs
```

轮询桥的待处理条目并自动用第一个选项应答，用于验证「DSH → 桥 → 应答 → DSH」全链路（配合任意一条真实提问/审批使用）。

另外批准页底部有「📤 发送测试推送」按钮，可随时验证推送通道；或直接访问 `GET http://<桥地址>:3377/test?k=<accessKey>`。

## 🛠 运维 Ops

- 健康检查：`GET http://127.0.0.1:3377/healthz` → `{"ok":true,"dshConnected":true,...}`
- 日志：控制台 + `bridge.log`
- 事件流断线自动指数退避重连；重连后宿主重放未处理的审批/提问，桥会重新提醒
- 条目保留时长由 `ttlMinutes` 控制（默认 1440 分钟），超时自动清理

## ❓ 常见问题 FAQ

- **`未授权`**：链接丢了 `?k=...`，或 `config.json` 被重置。用启动时控制台打印的完整地址。
- **推送了但链接打不开**：`publicBaseUrl` 还是 `127.0.0.1`，改成手机可达地址（见上）。
- **手机上显示原始 JSON**：旧版发布的遗留消息；升级后新消息即为正常通知（标题 + 可点击）。
- **审批已在电脑上处理**：手机再点会提示「已被其他端处理」，属正常（先到先得）。
- **点旧通知显示"链接已过期"**：桥重启过或条目已失效，页面会引导回批准页主页。

## 📄 许可 License

[MIT](LICENSE) © [citzien](https://github.com/citzien)
