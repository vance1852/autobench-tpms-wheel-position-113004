# 轮组换位后的胎压探头定位与告警接续

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

rotated 是某轮设备已经实际旋转，pulses 为同窗候选探头。active-map 是车端读回。alert-shown 表示实际显示，压力区间如跨阈值需保留不确定。

## 定位原则

- 只有互相重叠的读头窗口构成联合关系。一次在两轮上同时转动只说明脉冲集合落在这两轮上，
  不能命名左右；单轮实转、对一侧读头单次激励或独立位置实扫才给出区别证据。
- 轮位映射是单射：同一探头不能占两个轮位，脉冲数与参与轮位数也必须一致。
  仍可能在储位的探头同样不能借来完成轮位证据。
- 两轮共转与单轮实转若只是同一物理实转的两种读法，会得到同样的结果；出现两条记录
  不等于两种模式都可辨别。推定按 fit 逐步收窄，每步保留全部相容映射。
- 未能定位的探头只保留“可能轮位”集合。低压值在定位完成前不按正常处理，也不归入单侧；
  已定位部分继续维持日常告警。
- 车端和工具可能各自生效一份轮位表。旧表只是历史；旧轮组表迟到补送也不能让告警切回
  上一装配。换位前的告警随探头接续到新轮位，只有探头已定位且新读数为正常才算缓解。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入、定位推定及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。

## 命令行

    node tool.mjs                    分析 fixtures/records.json 并打印定位与告警报告
    node tool.mjs <资料目录>          读取指定的同结构目录（须带 manifest.json）
    node tool.mjs --wire             解码 fixtures/wire.json 后分析
    node tool.mjs --connect host port 从 TCP 读换行分隔 JSON 后分析
    node tool.mjs --threshold 7      覆盖低压阈值
    node tool.mjs --json             输出完整视图

报告包含：各 fit 的轮位形成证据（每条激励是 names / narrows / confirms / redundant /
rejected 哪一类）、未定轮位的补测计划与预算、每条告警的 confirmed / carried /
mislocated / unpositioned 判定与低压是否缓解、车端当前生效表与定位的差异，以及
单射、证据相容、迟到旧表、车端显示等核对项。

`positioning.mjs` 导出 `normalizeRecords`（校验与归一）、`position`（逐 fit 推定与证据分类）
和 `analyze`（完整视图）；`transport.mjs` 导出 `readSource`、`lineDecoder`、`parseMessages`
与回环重放工具。
