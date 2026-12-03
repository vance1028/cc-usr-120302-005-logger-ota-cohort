# 状态模型与事件约定

所有时刻都是场景基准之后的毫秒。区间统一左闭右开。状态目录默认 `.run/demo`，
删除后可用 `init` 从零重建，适合反复演练。

## 目录内容

| 路径 | 含义 |
| --- | --- |
| `journal.ndjson` | 唯一权威变更流，每行一个事件，只追加 |
| `state.json` | journal 回放后的快照，仅用于检视，可随时删除重建 |
| `firmware-registry.json` | 固件登记册：逐块摘要与签发签名 |
| `keys/ed25519.json` | 本地演练签发密钥（Ed25519，PEM） |
| `consumer/telemetry.ndjson` | 归一化后的遥测帧，含 realtime/backfill 判定 |

## 升级尝试状态机

```
queued ──首个块到达──▶ downloading ──块全部到齐──▶ downloaded
                          │ 中断                    │ 写入槽位（再次逐块核对）
                          └─保持已持块，续传不重传   ▼
                                                  installed ──试启动──▶ pending-confirm
                                                                          │
                                   自检 pass + 首启确认 ───────────────▶ confirmed
                                   首启失败（双槽）──▶ rolled-back（A 槽自动回退）
                                   首启失败（单槽）──▶ bricked（现场恢复队列）
```

- `downloaded/installed/pending-confirm` 都是“下载成功但升级未完成”，由 `pending` 列出。
- `superseded`：尝试被新批次取代；`failed`：砖化后现场恢复完成，旧尝试收口。
- `resultUnknown`：安装结果回报不明的标记，仅提示控制端去 `reconcile`，不改变状态机。

## 事件类型

| 事件 | 触发命令 | 关键载荷 |
| --- | --- | --- |
| `scenario-initialized` | `init` | 台账快照、各车基线槽位 |
| `cohort-created` | `cohort` | 批次、窗口、流量预算、车辆→尝试映射 |
| `download-accepted` / `part-received` / `download-completed` / `download-interrupted` | `push` `download` `interrupt` | 尝试、块标识、字节数 |
| `install-result-unknown` | `unknown` | 尝试 |
| `slot-written` | `install` | 槽位（双槽 B / 单槽 A） |
| `trial-booted` | `trial` | 槽位、自检状态、启动标识 bootId |
| `self-check-reported` | `self-check` | 与试启动分离的独立自检回报 |
| `boot-confirmed` | `confirm` | 活动槽切换、新 bootId |
| `auto-reverted` | `fail-boot`（双槽） | 回退到 A 的版本与 bootId |
| `device-bricked` | `fail-boot`（单槽） | 进入 garage 恢复队列 |
| `garage-scheduled` / `garage-recovered` | `garage` `recover` | 预留窗口、恢复包、新 bootId |
| `device-rebooted` | `reboot` | 重启原因 |
| `substitute-assigned` / `substitute-released` | `substitute` `release-substitute` | 备用车与线路 |

## 幂等键

命令键由业务字段派生（见 `stableId`），例如批次键是
`cmd-cohort|<包>|<排序后车辆>|<窗口>`。同一命令键的第二次提交回放首事件、不产生新写入。
设备块、试启动、自检、确认各自有独立键，因此“重复批次”不会触发“重复安装”，
而合法的新环节（如先 `trial` 再 `self-check pass`）仍能推进状态。

## 遥测归一化与承诺

- `v1` 帧用扁平 `period`，`v2` 帧用嵌套 `range`，归一化后统一为
  `{ line, wire, period, tick, fwVersion, bootId }`。
- 帧身份是 `source|boot|seq`；重传可换 `deliveryId`，消费者只登记一次。
- 接收时刻 − 观测时刻超过 `service.backfillLagMs` 判为 `backfill`，否则 `realtime`。
- 班次承诺按时间轴切片统计每片的实时活跃车数，低于 `minByLine` 的切片记入 `shortfalls`。
- 班中审计给 `openRecordGaps`（晚归缓存还能补的记录缺口）；班后审计给
  `permanentlyMissed`（实时承诺已关闭，补传不可追溯修复）。

## 恢复优先级

`recovery` 对未解决队列项打分：砖化失去观测给基础分；直接导致当前班次某线路跌破
最低数加 100；双槽本地回退加 40（不占现场资源）；已排维修窗口加 20。
同级按车辆号稳定排序，保证演练可重复。
