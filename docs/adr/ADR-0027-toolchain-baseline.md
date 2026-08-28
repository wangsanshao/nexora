# ADR-0027：Node、TypeScript 与 pnpm 工具链基线

## 状态

Accepted

## 背景

Nexora 需要在 npm 用户的现有开发环境中运行，同时保持现代 ESM、类型检查、workspace 和供应链能力。用户明确要求最低 Node.js 版本为 `22.13.1`，不能把 Node 24 设为唯一运行时。

工具链必须可复现，不能依赖全局安装的浮动 `node`、`pnpm` 或 `typescript`。同时，编译时 API surface 不能高于最低运行时，否则代码可能通过类型检查却在 Node 22 上失败。

## 决策

### Node.js

- npm `engines.node` 固定为 `>=22.13.1`。
- CI 和 release 必须测试精确最低版本 `22.13.1`。
- 同时测试发布时的当前 Node LTS；2026-08-27 的调查版本为 `24.20.0`（Krypton）。
- 代码不得无条件使用高于最低版本才提供的 API；如确需使用，必须进行 capability detection 或提供 adapter/fallback。

### TypeScript

- 初始版本固定为 `7.0.2`。
- 使用 ESM-only、`NodeNext` 和 strict 配置。
- 使用 `@types/node@22.20.1` 约束编译期 Node API surface。
- TypeScript 7 与后续依赖的兼容性由阶段 0 各 spike 验证；只有真实阻塞证据才能通过新 ADR 调整版本。

### pnpm

- 固定 `pnpm@11.24.0` 和 registry integrity hash。
- 提交 `pnpm-lock.yaml`，CI 使用 frozen install。
- 不依赖开发机全局 pnpm 版本。
- 当前本机 Corepack 0.30.0 存在签名 key 过期问题；阶段 0 使用 npm 临时执行精确 pnpm 版本，不修改用户全局 Corepack。CI 后续选择带新 keyring 的 Corepack 或显式安装固定 pnpm。

### Workspace

- 根 package 为 private workspace。
- `@nexora-codeworks/nexora-code` 是唯一公开包。
- `@nexora-codeworks/testkit` 必须为 private。
- 所有 workspace package 使用相同 Node engines 基线。

## 替代方案

### 只支持 Node 24

未采用。它不符合用户要求，也会不必要地排除仍可运行产品的 Node 22 环境。

### 支持整个 Node 22 major

未采用。最低版本明确为 `22.13.1`，无需为更早的 Node 22 小版本增加测试和兼容负担。

### 使用浮动 `latest` 工具链

未采用。它使 lockfile、CI 和本地行为无法复现，也扩大供应链风险。

### 编译时使用最新 `@types/node`

未采用。最新类型可能暴露最低运行时不存在的 API。

## 后果

### 正面影响

- 用户可以在 Node 22.13.1 及以上版本运行 Nexora。
- 最低运行时 API 在编译阶段受到约束。
- pnpm 和 TypeScript 行为可复现。
- 当前 LTS 的验证可以提前发现未来升级问题。

### 代价

- CI 至少维护最低版本和当前 LTS 两条 Node 版本线。
- 新 Node API 需要 capability detection 或等待提高最低版本。
- CI 和开发脚本需要在执行前验证 pnpm 版本，避免错误版本悄悄生成不同锁文件。

## 验证

阶段 0 必须验证：

- 精确 pnpm 版本可以生成和 frozen-install lockfile；
- TypeScript 7.0.2 能在 Node 22.13.1 上执行；
- 最小 ESM/NodeNext 项目能在最低版本和当前 LTS 构建运行；
- 后续 Ink、OpenAI、SQLite、Execa 和测试工具在两条 Node 版本线上通过；
- public package、testkit 和根 workspace 的 engines 保持一致。

## 复审条件

- Node 22 到达不再适合支持的生命周期阶段；
- 关键依赖停止支持 Node 22.13.1；
- 安全修复要求提升最低 Node 版本；
- TypeScript 7 与必要生态出现无法规避的生产阻塞；
- pnpm 11 停止维护或供应链策略要求升级 major。

提升最低 Node 版本属于用户可见兼容变更，必须在发布说明和 SemVer 策略中明确处理。
