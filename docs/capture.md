# 采集资料

固件文件中的 pkg 和 part 是无执行能力的合成字节串。manifest 给出 SHA-256 和长度。所有版本号在引导版本内按数字段比较。下载回执只确认块，trial-boot 只确认试启动及其自检状态。补传遥测按原采集区间解释。线路最低数指每段需要通过实时入口持续供给观测的车辆数量。

每行一个传输封装。 `deliveryId` 标识投递，`receivedAtMs` 是站点接收时刻。原始 `frame` 由 `source`、`boot` 与 `seq` 标识，重传可换投递编号而保留原帧。`observedAtMs` 是来源已知或估计的观察时刻，设备载荷若包含原始 tick 或范围，应以该设备规约解释。两种时间都是场景基准之后的毫秒。区间采用左闭右开，null 代表未报告或尚无终点。

| 消息 | 载荷示例字段 |
| --- | --- |
| `cohort-request` | `candidates`、`package`、`window` |
| `download-complete` | `attempt`、`package`、`parts` |
| `download-progress` | `attempt`、`package`、`parts` |
| `telemetry` | `line`、`period`、`wire` |
| `trial-boot` | `attempt`、`package`、`selfCheck`、`slot` |
