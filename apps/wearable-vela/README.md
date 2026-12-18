# 鹊枢腕端（Xiaomi Vela Tier-2 微应用）

> **作者**：鸿枫 / hongmaple · https://scale-os.hongmaple.top/

基于 `Magpie Wrist Packet v1`（单包严格 ≤ 256 UTF-8 字节）构建的轻量手表微应用。

## 核心安全与体验设计
- **高危物理围栏**：`common/wrist-protocol.js` 在解析阶段校验 ≤256B 并在 `rk >= 2` 时物理剔除 `ok` / `allow` 动作，腕表界面仅保留「前往手机核验」提示与「腕上直接拒绝」。
- **风险分级震动波形**：低危单次轻震、中危双震、高危三次急促震动提示。
- **零安装互补**：未安装腕表微应用的普通手环继续走 `magpie-wearable-uts` 的 Tier-1 系统富通知短摘要镜像。
