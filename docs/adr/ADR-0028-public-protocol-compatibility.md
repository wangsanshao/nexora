# ADR-0028：公共协议兼容策略与机器可读 schema

## 状态

Accepted

阶段 6 在本地 macOS 验收（类型检查、完整普通 Vitest、空缓存离线 pack/install）通过后接受；不据此宣称跨平台验收完成。

## 实施状态

- `nexora.jsonl` v1 以 `protocol: "nexora.jsonl"`、`v: 1`、`seq` 和三行 allowlist 字段输出，投影实现位于 `protocol/jsonl/v1/events.ts`。
- `protocol/schema/jsonl-v1.ts` 从一张声明式表生成 JSON Schema（2020-12），`oneOf` 覆盖 7 种事件，每个分支 `additionalProperties: false`；`jsonlV1EventTypes` 由覆盖表派生，向联合类型新增成员会导致编译失败。
- `nexora protocol schema [jsonl|all]` 输出 schema；`nexora config schema` 输出配置 schema。
- 测试用最小 JSON Schema 校验器验证投影产出的每个事件（含 JSON 往返），并断言额外字段、未知枚举、缺失字段与非法 `seq` 被拒绝。

## 背景

JSONL v1 是首个面向外部消费者的稳定候选面，但它此前只是 TypeScript 联合类型与若干投影函数：没有机器可读 schema，消费者只能用肉眼对照源码；新增字段或事件也没有可执行的检查。

同时 app-server 仍处于 experimental，把它与稳定 JSONL 混在同一套兼容承诺里会让"哪个面可以依赖"变得含糊。

## 决策

### 稳定面与实验面分开

- 稳定候选：CLI flags/exit codes、`nexora.jsonl` v1、`AgentClient` 公共方法。
- 实验面：`nexora.app-server`（protocol revision 1）。它可以随版本变更，且**不生成稳定 schema**；schema 一旦发布就意味着承诺。

### 字段是 allowlist，不是"至少包含"

- 每行只有一个对象，字段集合封闭；prompt、assistant 文本、工具参数与输出、图片 bytes 不会出现（由投影 allowlist 保证）。
- schema 对生产者是权威：新增字段必须同时修改投影与 schema，否则测试失败。
- 消费者仍应容忍未知字段：我们不承诺冻结"消费者必须拒绝什么"，只承诺"生产者会发什么"。

### 兼容规则

| 变化 | 版本动作 |
| --- | --- |
| 新增事件类型 | v1 内允许；消费者必须忽略未知 `type` |
| 给已有事件新增字段 | 允许（schema 同步更新）；消费者不得因未知字段崩溃 |
| 删除/重命名字段、改变语义或枚举含义 | 进入 v2 |
| `seq` 起始值、单调性或 fault 语义变化 | 进入 v2 |
| app-server 方法/参数变化 | 只需声明 experimental revision 变化 |

`seq` 从 1 开始、连续递增；出现缺口意味着流已 fault，消费者必须通过 `thread/read` 或重新运行重同步，而不是继续假设无损。

### schema 是发布物，不是内部文档

- `$id` 固定为 `https://nexora.dev/protocol/jsonl-v1.json`，`$schema` 为 2020-12。
- 通过 CLI 输出，可直接写入仓库或作为契约测试输入；不需要额外构建步骤或网络下载。
- schema 不包含示例值或路径，发布它不会泄露运行数据。

## 替代方案

### 只保留 TypeScript 类型

未采用。外部消费者（非 TS 语言）无法使用，且类型无法表达 `additionalProperties: false` 与枚举封闭性。

### 用 Ajv 在运行时校验输出

未采用。会引入运行时依赖；输出由 allowlist 投影构造，运行时再校验一遍是重复成本。schema 用于外部契约与测试，不用于热路径。

### 给 app-server 也生成稳定 schema

未采用。app-server 仍是 experimental，冻结它会与"每个 revision 可 breaking"自相矛盾。

### 允许 v1 内删除字段并标记 deprecated

未采用。删除字段对严格消费者是破坏性变化；v1 内只增不减，弃用只能通过文档与后续 v2 完成。

## 后果

- 每次改动 JSONL 输出都必须同时更新 schema，否则测试失败；这是刻意的摩擦。
- schema 与投影是两份声明，仍可能出现"都改了但语义不一致"的情况；测试只能覆盖结构与已知样例。
- app-server 消费者没有 schema 可依赖，必须按 experimental 对待。
- v2 的触发条件变多（任何删除/重命名/语义变化），未来需要一次显式的版本升级流程。

## 验证

1. `test/protocol/schema/jsonl-v1.test.ts`：7 种事件全部通过 schema（含 JSON 往返）；额外字段、未知枚举、缺失字段、`seq: 0`/`1.5`、错误 `protocol` 常量被拒绝；分支数量与事件类型一一对应；每个分支 `additionalProperties: false` 且 required 包含 `protocol`/`v`/`seq`/`type`。
2. `test/cli-commands.test.ts`：`protocol schema` 输出 `jsonl/v1`，`protocol schema jsonl` 等价，未知面 exit 2 且 stdout 为空。
3. 现有 `test/protocol/jsonl-v1.test.ts` 继续验证投影顺序与 allowlist。
4. `pnpm verify:pack` 仍以空依赖、空缓存离线安装通过。

## 复审条件

- 需要发布 v2（字段删除、重命名或语义变化）。
- app-server 提升为稳定面，需要独立 schema 与兼容承诺。
- 出现非 JSON 的消费者需求（例如 protobuf 或 flatbuffer 镜像）。
- schema 需要携带示例、默认值或条件约束（`if/then`）才能被消费者正确使用。
