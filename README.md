# 鹊枢 X（Magpie Hub X）

> **作者**：鸿枫 / hongmaple · [作者官网](https://scale-os.hongmaple.top/)  
> **商业授权**：`2496155694@qq.com` · 微信 `mapleCx330` · QQ `2496155694`  
> **技术交流 QQ 群**：`628043364`（仅限技术交流，商业授权请走邮箱、官网或联系作者微信/QQ）  
> **自媒体**：[X (@hongmaple0820)](https://x.com/hongmaple0820) · [B 站主页](https://space.bilibili.com/435181713) · 微信公众号「鸿枫技术栈」

**鹊枢 X** 是与 `magpie-hud`（鹊楼）原生协同的跨端多 Agent 实时指挥中枢，包含：

- **`packages/protocol`**：零依赖 X25519 + HKDF-SHA256 + ChaCha20-Poly1305 E2EE 信道（含纯 JS 无 `node:crypto` 互通引擎 `PureSealedChannel`）、`zstd` v2 压缩与能力协商、5 轨候选地址分类与 Orca 同款并发竞速器、三态零回声群聊与穿戴设备协议契约。
- **`packages/relay-server`**：零知识盲转 E2EE 中继服务器（支持本地 Node 运行、Docker 单容器、Cloudflare Workers + Durable Objects 全球边缘部署）。
- **`services/magpie-hubd`**：主机端守护网关（复用 `magpie-hud` 27 类扫描器 / Truth 模型 / 多源额度仲裁 / 情报雷达 / 阻塞审批通道），集成：
  - **5 轨自适应内网穿透（`TransportManager`）**：LAN 直连、Tailscale（Direct IP + `tailscale serve --bg --https` 防端口冲突）、Cloudflare Tunnel（自定义/Quick Tunnel）、零知识 E2EE 盲转中继、托管反向 SSH 隧道（严格 `shell: false` 与参数注入防护）。
  - **真实流式执行引擎（`AgentHub`）与回环 MCP 桥（`LoopbackMcpServer`）**：支持 Claude / Codex / Gemini / OpenCode / DSH / Qwen 等会话启动、事件游标断线续传、`clientMessageId` 幂等、`(instanceId, turnToken)` 围栏取消与插话排队，并通过随机 Bearer Token 回环 MCP 向 CLI Bot 注入 `post_to_group` / `delegate_work` / `settle_work`。
  - **多 Bot × 多群组 & 工作区引擎**：扫码配对、SQLite 三态零回声群聊、Git Worktree / 普通目录工作区与零污染隐藏检查点、1ms 本地语音指令文法。
- **`apps/mobile-uniappx`**：`uni-app x` 多端原生工程（Android / iOS / HarmonyOS NEXT / 微信小程序）+ 6 个 UTS 原生插件，已实现并发候选竞速与微信小程序纯 JS 端到端 X25519 + ChaCha20-Poly1305 加解密。

## 快速验证（Node.js >= 22，零第三方依赖）

```powershell
cd E:\project\maple\magpie-hub-x
npm test
```

## 本机内网穿透环境只读探测（不修改本机 Tailscale / Cloudflared 服务）

```powershell
node "E:\project\maple\magpie-hub-x\services\magpie-hubd\src\cli.mjs" probe
```

## 启动主机守护进程与生成扫码配对码

```powershell
node "E:\project\maple\magpie-hub-x\services\magpie-hubd\src\cli.mjs" start
```
