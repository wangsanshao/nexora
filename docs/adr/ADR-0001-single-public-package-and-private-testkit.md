# ADR-0001：单一公开包与私有 Testkit

## 状态

Accepted

## 背景

Nexora 将包含领域模型、Thread Actor、模型适配器、工具系统、持久化、CLI、TUI 和协议等多个内部模块。这些模块需要清晰的依赖边界，但内部模块边界不等于 npm 发布边界。

项目初期没有独立 SDK 消费者，也没有需要分别发布、独立版本管理或独立维护兼容性的子产品。如果过早拆成多个公开 npm 包，会立即引入：

- 多包版本协调和发布顺序；
- 公共 API 面扩大；
- workspace 内部实现被外部依赖；
- breaking change 和迁移成本；
- 安装、测试和供应链复杂度。

同时，集成测试需要可复用的 fake model、fake tool、fixture server、fault-injecting journal 等测试设施。这些能力不应进入生产包或成为公开 API。

## 决策

Nexora 首版采用两个 workspace package：

1. `packages/nexora`
   - 唯一可发布的 npm 包；
   - 提供 `nexora` CLI；
   - 内部通过目录、TypeScript 配置、lint 和依赖规则维护模块边界；
   - 只显式导出经过兼容性承诺的入口。

2. `packages/testkit`
   - `private: true`；
   - 只供仓库内测试和 spike 使用；
   - 不参与 npm 发布；
   - 不得被生产运行时代码依赖。

首版不把 `domain`、`application`、`ports`、`adapters`、`protocol`、`client`、`tui` 等内部目录拆成独立公开 npm 包。

计划中的初始公共面仅包括：

- `nexora` 命令；
- 稳定后明确导出的 JSONL 协议入口；
- 稳定后明确导出的 AgentClient 入口；
- 实验性 app-server 使用独立、明确标注 experimental 的入口。

任何未在 `package.json#exports` 中显式导出的路径都视为内部实现。

## 替代方案

### 多个公开 npm 包

例如从第一天发布 `@nexora/core`、`@nexora/protocol`、`@nexora/openai`、`@nexora/tui`。

未采用，因为当前没有独立消费者证明这些发布边界稳定，且会放大版本、兼容和发布成本。

### 单包且不设 Testkit

未采用，因为 fake、fixture 和故障注入能力会混入生产包，增加误发布和生产依赖测试代码的风险。

### 单仓库单 package，不使用 workspace

未采用，因为 private testkit 需要独立依赖边界；workspace 也便于验证生产包不会依赖测试包。

## 后果

### 正面影响

- 用户只安装一个 npm 包。
- 发布、升级和回滚路径更简单。
- 内部架构可以在不扩大公共兼容面的前提下演进。
- Testkit 不会进入生产 tarball。
- 后续只有在真实需求出现时才承担拆包成本。

### 代价

- 需要通过静态依赖规则和代码评审维护包内模块边界。
- 仓库内部增量构建粒度可能小于多包方案。
- 未来拆包时需要设计正式迁移路径。

## 验证

阶段 0 的 workspace、构建和 pack 基线必须验证：

- 只有 `packages/nexora` 可以执行 `npm pack`；
- `packages/testkit/package.json` 包含 `private: true`；
- 生产包的依赖图不包含 testkit；
- tarball files allowlist 不包含 testkit、spikes、fixtures 或内部文档；
- 未声明的内部路径不能被包外消费者通过 exports 导入。

## 复审条件

满足以下任一条件时复审：

- 出现需要独立版本和兼容承诺的嵌入式 SDK；
- 协议包被多个独立产品真实使用；
- Provider 或执行后端需要独立发布周期；
- 单包体积、安装速度或构建性能出现经过测量的不可接受问题；
- 企业部署要求将某些适配器或 native helper 独立分发。

复审不代表必须拆包；新的发布边界必须有明确消费者、版本策略和迁移方案。
