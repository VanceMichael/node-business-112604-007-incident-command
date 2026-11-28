# 接处警协同后端（本地合成演练）

面向接警员、调度员与现场指挥的 Node.js 协同后端，接收结构化报警、人工核实、力量调派与现场回执。**不自动生成救援建议，不对接真实报警或车辆设备**，所有人物与编号均为合成值。

## 技术形态

- 零第三方运行依赖，仅使用 Node.js 22 内置模块（`node:http`、`node:fs`、`node:crypto`）。
- **事件溯源**：所有办理结果先追加写入 `events.log`（append + fsync），再投影到内存；重启完整重放重建状态，无快照依赖。
- 进程内命令串行执行，配合车辆状态机保证并发下“同一车辆只有一个有效任务”。
- 指令内容用 sha256 指纹固定（字段顺序无关），车端只能确认实际收到的版本。

## 目录

```
src/
  server.mjs              进程入口（HTTP + 事件库装载）
  http.mjs                路由、鉴权头、JSON 协议
  app.mjs                 应用门面（串行命令、幂等、查询视图）
  store.mjs               只追加事件日志与重放
  state.mjs               事件 → 当前事实的投影 reducer
  domain-base.mjs         公共校验、角色与实体查找
  commands-incident.mjs   接警、联络、合并、拆分、争议裁决
  commands-dispatch.mjs   派车、待查明、撤回、故障替换、指令版本
  commands-handover.mjs   交班、现场结束、结案清单
support/
  drill-scenario.mjs      可重现的完整演练时间线
  peer.mjs                外部车端替身（既有联调工具）
test/                     14 项 node:test 测试
docs/接口说明.md           全部办理与查询接口、错误码、规则
```

## 运行与检查

```sh
npm ci --ignore-scripts     # 无第三方依赖，仅对齐环境
npm run check:data          # 合成资料格式核查
npm test                    # 14 项测试：领域规则、并发、HTTP、重启接续
npm start                   # 启动后端，默认 127.0.0.1:4400
npm run drill:fresh         # 命令行重现完整流程（见下）
```

事件日志默认在 `.local/drill/events.log`（已在 `.gitignore`）。可用环境变量 `DRILL_PORT`、`DRILL_HOST`、`DRILL_DATA_DIR`、`DRILL_KEY` 覆盖。

## 可重现的演练过程

`npm run drill:fresh` 用固定合成编号串起全部关键情节，并在每个被规则阻止的节点打印错误码与缺口：

1. 同栋楼两通独立来电 → 只生成“同地址待核线索”，不自动合并；
2. 联络任务建档、派车；能力不足的派车被阻止并说明能力缺口；
3. 接警负责人确认合并 → 未完成联络与已派力量全部带入，重复派车被阻止；
4. 指令两版本发布 → 错指纹/未知版本的确认被拒绝，未确认版本持续可见；
5. 发现误合并发起拆分 → 联络必须全归属，争议车辆保留责任人挂账，事后裁决；
6. 车辆故障、撤回未确认 → 替换必须显式区分接替/重复出动，原记录不覆盖；
7. 调度交班 → 未明车辆与未完成联络逐项接手，未全部确认不能交班；
8. 现场结束 → 车辆不自动释放、人员不自动判安全，结案清单逐项处理后才结案。

不带 `--reset` 再跑一次 `npm run drill` 会走“重启接续校验”：从同一事件日志重建全部警情与车辆事实，验证重启后责任关系不丢。

## 核心业务规则（接口强制，非文档约定）

- 合并仅 `lead` 可确认；拆分漏分配联络任务直接阻止；争议车辆责任人永不被清空。
- 车辆状态：`idle / reserved / unverified / engaged / faulted`；`unverified`（车端已收悉未响应、撤回未确认）一律不可再派。
- 故障替换：`takeover` 建立接替关系，`duplicate` 原车记录并行保留；能力缺口阻止并返回缺口标签。
- 交班未逐项接手返回 `HANDOVER_INCOMPLETE`；结案清单未清零返回 `CLOSURE_BLOCKED`，例外必须带依据与承接责任人。

接口路径、角色矩阵与错误码见 [docs/接口说明.md](docs/接口说明.md)。既有车端替身的联调语义见 [docs/联调协议.md](docs/联调协议.md)。
