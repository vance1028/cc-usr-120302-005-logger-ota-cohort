# 车载记录终端的灰度升级与采集连续性

仅观测终端的固件目录与合成状态消息。固件内容是不可执行的演练文件，版本、摘要和槽能力是独立属性。

本地资料使用 Node.js 22 或更新版本，无第三方依赖。

- `npm run check` 检视默认采集文件的消息类型与数量，可传入另一个 NDJSON 文件。
- `npm test` 运行输入资料测试。

`fixtures/profiles.json` 保存合成档案和规则，`fixtures/capture.ndjson` 记录采集原件。字段约定见 [采集资料](docs/capture.md)。
