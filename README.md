# 鹊枢 X（Magpie Hub X）

> **作者**：鸿枫 / hongmaple · [作者官网](https://scale-os.hongmaple.top/)  
> **商业授权**：`2496155694@qq.com` · 微信 `mapleCx330` · QQ `2496155694`  
> **技术交流 QQ 群**：`628043364`（仅限技术交流，商业授权请走邮箱、官网或联系作者微信/QQ）  
> **自媒体**：[X (@hongmaple0820)](https://x.com/hongmaple0820) · [B 站主页](https://space.bilibili.com/435181713) · 微信公众号「鸿枫技术栈」

[![License](https://img.shields.io/badge/License-Community%20v2.0-10b981.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](https://nodejs.org/)
[![Stars](https://img.shields.io/github/stars/hongmaple0820/magpie-hub-x?style=flat&logo=github&label=Stars)](https://github.com/hongmaple0820/magpie-hub-x/stargazers)
[![Star](https://img.shields.io/badge/Star-Support%20the%20project-f59e0b.svg)](https://github.com/hongmaple0820/magpie-hub-x/stargazers)

> **⭐ 如果鹊枢 X 帮你把多 Agent 串起来了，请去仓库点个 Star —— [在 GitHub 点一下](https://github.com/hongmaple0820/magpie-hub-x/stargazers)，让更多开发者发现它，也是作者持续维护的最大动力。**
>
> **为什么值得 Star：** ① **让更多开发者搜到它** —— GitHub 搜索与推荐看 Star 数，一次点击会让下一个需要它的人更容易发现；② **告诉作者值得继续做** —— Star 是最直接的「有用」信号，新功能围绕真实需求迭代；③ **免费且不解锁任何功能** —— 点 Star 不花钱，也不解锁任何东西，纯粹是一句「值得做下去」的认可。
>
> **Star 之后顺手三件事：** 在仓库点 **Watch → Custom → Releases only** 订阅新版本 · 到 [Issues](https://github.com/hongmaple0820/magpie-hub-x/issues?q=is%3Aissue+label%3A%22good+first+issue%22) 挑一个 `good first issue` 或[开一条 Issue](https://github.com/hongmaple0820/magpie-hub-x/issues/new) 说需求 · 把仓库转给同事或群友，顺手也看看同作者的 [magpie-plugin-pack](https://github.com/hongmaple0820/magpie-plugin-pack)（鹊巢 + 鹊楼）。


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

---

## ⭐ Star History

[![Star History Chart](https://api.star-history.com/svg?repos=hongmaple0820/magpie-hub-x&type=Date)](https://star-history.com/#hongmaple0820/magpie-hub-x&Date)

如果鹊枢 X 对你的多 Agent 工作流有帮助，欢迎去 [GitHub 仓库点个 Star](https://github.com/hongmaple0820/magpie-hub-x/stargazers) ⭐ —— 每个 Star 都会让更多开发者看到它。
