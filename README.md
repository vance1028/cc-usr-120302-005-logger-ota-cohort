# 车载记录终端的灰度升级与采集连续性

仅观测终端的固件目录与合成状态消息。固件内容是不可执行的演练文件，版本、摘要和槽能力是独立属性。终端只运行遥测采集，升级不触碰驾驶控制。

本地资料使用 Node.js 22 或更新版本，无第三方依赖。

## 快速开始

```bash
npm run build:packages   # 按 profiles.json 确定性重建合成包块与清单
npm test                 # 23 项不变量测试
npm run demo             # 端到端演练，状态写入 .run/demo，可反复运行
```

演练覆盖：固件登记/签发、灰度批次准入、分片下载中断与续传、安装回报不明后的重启核对、
双槽本地自动回退、单槽砖化与维修窗口恢复、班次承诺核算、备用车承接、晚归缓存补传，
以及采集原件复放去重。所有时刻都是场景基准之后的毫秒，用 `--now` 固定，结果可重复。

## 三个分组入口

| 入口 | 职责 | 子命令 |
| --- | --- | --- |
| `bin/fleet.mjs` | 控制端/运维 | `init` `plan` `cohort` `cohorts` `next-batch` `pending` `recovery` `garage` `reconcile` `substitute` 及固件登记签发 |
| `bin/device.mjs` | 设备侧 | `push` `download` `interrupt` `install` `unknown` `trial` `self-check` `confirm` `fail-boot` `reboot` `health` |
| `bin/consumer.mjs` | 采集消费者 | `ingest-capture` `emit` `coverage` `backfill` `takeover` `frames` |

`bin/ota.mjs` 是统一入口，包含全部子命令；分组入口只转发各自被允许的子集。
每个命令都接受 `--state <目录>`（默认 `.run/demo`）、`--now <毫秒>` 与 `--json`。

## 关键边界

- **下载成功 ≠ 升级完成**。块到齐只产生 `downloaded`；写入槽位是 `installed`；
  试启动后是 `pending-confirm`；只有自检通过并经首启确认才是 `confirmed`。
  `pending` 命令始终列出卡在下载之后、确认之前的车辆。
- **四个独立可核对环节**：登记按块核对 SHA-256；签发用 Ed25519 对摘要签名，
  试启动前验签并核板型/引导版本；写入槽位前再次逐块核对；自检由设备独立回报。
- **重启只认真实状态**。所有变更追加到 `journal.ndjson`，控制端重启后从头回放，
  定位设备已持有的片段与活动版本，不信任任何一次“安装结果回报”。
- **重复请求幂等**。批次由包、车辆集合与窗口派生稳定命令键；客服再次发起同一批次
  直接回放既有事件，已重启的终端不会重复安装。已运行目标版本的车拒绝再装。
- **旧编码长期可识别**。`v1`（旧板型）与 `v2`（新板型）遥测在同一入口归一化，
  升级后或未升级的车都能被消费者识别。
- **实时承诺与补传记录分离**。只有实时入口的帧支撑班次最低数；晚归缓存标记为
  `backfill`，只补记录。班次结束后未满足的实时承诺成为永久错过，补传不能追溯修复。

## 板型与恢复资源

- `L2` 双槽（`revert: local`）：新包写 B 槽，首启失败自动回退 A 槽，不占现场资源。
- `L1` 单槽（`revert: garage`）：整包写入 A 槽，首启失败即砖化，进入现场恢复队列，
  只能在台账预留的 `garageSlots` 窗口内恢复。

`plan` 会同时给出准入清单、窗口流量预算（只计设备尚缺的块）与维修窗口容量；
`recovery` 按“影响当前班次承诺 > 本地可自动回退 > 已排维修窗口”排序。

## 文件布局

```
bin/            CLI 入口（统一 + 三个分组）
src/lib/        时钟、版本比较、区间、线路编码、哈希
src/core/       固件登记、事件台账、设备归约、设备代理、消费者、计划器
src/cli/        装配与端到端演练编排
fixtures/       profiles 台账、包清单、合成包块、采集原件 NDJSON
test/           node:test 不变量测试
tools/          采集检视与合成包生成
.run/<目录>/    演练状态（journal、快照、密钥、消费者帧），可整体删除重建
```

字段与消息约定见 [采集资料](docs/capture.md)，状态机与事件见 [状态模型](docs/state-model.md)。
