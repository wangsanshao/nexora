# 阶段 8 退出条件：storage/config migration 框架 + rollback 演练

> 维护：随阶段 8 收尾刷新。本文记录「storage/config migration 与 rollback 演练完成」退出条件的调研结论、机制设计、演练路径、验证方式与如实记录的缺口。路径相对 `packages/nexora/`，ADR 编号见 [ADR_INDEX.md](./ADR_INDEX.md)。

## 结论总览

| 项 | 结论 | 主要证据 |
| --- | --- | --- |
| config 迁移链 | 已建立最小可用框架，当前链为空（beta 阶段 `schemaVersion` 一直为 1，未发生真实 schema 迁移）；`parseConfigDocument` 已接入 | `src/application/migration/migration-chain.ts`、`src/application/config/migrations.ts`、`src/application/config/schema.ts` |
| journal manifest 迁移 | 已有 v1→v2 就地升级（image 记录触发）；无正式回滚演练，属既有行为 | `src/adapters/persistence/segmented-thread-journal.ts` |
| SQLite projection 迁移 | 已有 `PRAGMA user_version` 0→1 迁移，fail-closed | `src/adapters/persistence/sqlite-projection-core.ts` |
| rollback 演练 | 已用「构造历史版本 fixture → 迁移 → 回滚 → 完整性验证」自动化测试完成 | `test/application/migration/migration-rollback-drill.test.ts` |
| 验收 | `pnpm build` 与 `pnpm vitest run` 全绿 | 本阶段收尾执行记录 |

---

## 1. 调研现状

### 1.1 config schema 版本

- 磁盘文档唯一版本 `schemaVersion: 1`，常量 `currentConfigSchemaVersion`（`src/application/config/schema.ts:1042`）。
- `parseConfigDocument` 原逻辑：缺失/非整数版本 → `CONFIG_INVALID`；其它整数版本（更旧或更新）→ `CONFIG_SCHEMA_UNSUPPORTED`，**没有迁移链**（原注释与 ADR-0016 明确「no migration chain: the format is edited in place」）。
- ADR-0016 规定的版本演进规则：1.0 冻结前只有一个版本、不做真实迁移（beta.1～beta.5 已发布但 `schemaVersion` 一直为 1，beta.1 之后仅新增可选字段 `webSearch`、`allowWebSearch`）；1.0 冻结后若已发布格式必须变更，先升到 v2 并同时提供前向迁移，写盘迁移需满足 backup/原子替换/回滚三项条件。

### 1.2 journal manifest 版本

- manifest 有 `schemaVersion: 1 | 2`（`segmented-thread-journal.ts:44`），`validateManifest` 接受 1 和 2。
- v1→v2 是**就地升级**：append 一条含 image 引用的记录时，若 manifest 仍为 v1，就地发布 v2（`:158-162`）。这是「写入时升级」，不是「加载时内存迁移」，也没有回滚演练。

### 1.3 SQLite projection 结构

- `sqlite-projection-core.ts` 用 `PRAGMA user_version` 承载 `schemaVersion = 1`；`#migrate()`（`:300`）在 open 时做 0→1 建表，`current > schemaVersion` 抛 `projection_schema_newer`（fail-closed）。这是项目里已有的「加载时迁移」范本。

### 1.4 关键评估结论

- **当前没有真实的旧版本数据可迁移**：0.0.1-beta.1～beta.5 已发布，但 config `schemaVersion` 一直为 1，beta.1 之后仅新增可选字段（`webSearch`、`allowWebSearch`），未发生真实 schema 迁移；journal 的 v2 是 image 扩展，projection 是 v1。1.0 冻结前刻意不做真实迁移（直接演进 v1）。
- 因此按任务约束，用**构造历史版本 fixture + 迁移到当前 + 回滚**的方式模拟，验证迁移与回滚不破坏旧数据。

---

## 2. 机制设计

### 2.1 通用 migration 链框架

新增 `src/application/migration/migration-chain.ts`，一个零依赖、纯内存的版本迁移链：

- `MigrationStep<TDocument>`：`{ from, to, migrate, rollback }`，要求 `to === from + 1`（相邻），`from`/`to` 为正整数。
- `MigrationChain<TDocument>`：`add()` 注册步骤、`migrate()` 前向应用、`rollback()` 反向应用；`from === to` 为恒等；链本身不改写磁盘、不改动输入文档（步骤负责返回新对象）。
- `MigrationError`：fail-closed 的可读错误码——
  - `MIGRATION_CHAIN_INVALID`：注册了非法/重复步骤。
  - `MIGRATION_PATH_MISSING`：前向/反向行走时缺某一步（`v → v+1` 无注册步骤），报错精确点名缺失边。
  - `MIGRATION_DIRECTION_INVALID`：方向与目标版本不符或版本非正整数。
- 错误只携带版本号与稳定 code，不携带文档内容。

### 2.2 config 层接入

新增 `src/application/config/migrations.ts`：

- `configMigrationChain`：config 磁盘文档的迁移注册点，**当前为空**（仅 v1，无真实旧版本数据）。
- `applyConfigMigrations(document, fromVersion, currentVersion, chain?)`：config 层与框架之间的胶水，默认用 `configMigrationChain`，演练可注入自定义链。

修改 `src/application/config/schema.ts`：

- 新增错误码 `CONFIG_MIGRATION_MISSING`（`errorMessages` 同步补充固定文案）。
- `parseConfigDocument` 的版本处理改为三段：
  - `version > current` → `CONFIG_SCHEMA_UNSUPPORTED`（升级 nexora）。
  - `version < current` → `applyConfigMigrations` 内存迁移；无路径 → `CONFIG_MIGRATION_MISSING`（fail-closed）。
  - `version === current` → 原样解析。
- 如实说明：当前 `current = 1`，`version < current` 分支在真实数据下不可达（版本是正整数，不存在小于 1 的合法旧版本）；该分支是 1.0 冻结后第一个真实迁移的**接线点**，其正确性由演练测试通过 `applyConfigMigrations` 注入链验证。

修改 `src/adapters/config/config-files.ts`：`isPassthroughConfigError` 放行 `CONFIG_MIGRATION_MISSING`，让该码在文件加载边界不被折叠成 `CONFIG_INVALID`。

修改 `src/cli/configuration.ts`：`configFailureMessage` 将 `CONFIG_MIGRATION_MISSING` 作为可读码输出（不再落到 `configuration_unavailable`）。

### 2.3 边界与约束遵守

- **只在加载时内存应用、不改写磁盘**：`migrate`/`rollback` 均为纯函数式，不触碰文件系统。
- **复用现有结构、不重写存储**：journal 与 SQLite 的既有行为未改动；新框架与 config 解析共用同一 `parseConfigDocument` 入口。
- **不引入新依赖**：仅使用 `node:` 与既有 domain 工具。
- **fail-closed**：缺步骤/新版本/方向错误都抛稳定错误码，绝不静默返回半迁移结果。

---

## 3. rollback 演练路径

演练文件：`test/application/migration/migration-rollback-drill.test.ts`。

演练链模拟 1.0 冻结后 config 格式的两次演进（v1→v2→v3），每步可逆：

- **v1→v2**：legacy `provider` + `modelName` 折叠为 `model: { provider, id }`（对应 ADR-0045 的 model 选择形态）。
- **v2→v3**：顶层 `service_tier` 折叠进 `modelParameters.service_tier`（对应 ADR-0047 的折叠）。

演练路径：

1. **构造历史版本 fixture**：v1 文档 `{ schemaVersion: 1, provider, modelName, service_tier, modelParameters }`。
2. **迁移到当前（v3）**：`drillChain.migrate(fixture, 1, 3)`，断言 v3 结构与语义等价。
3. **回滚到 v1**：`drillChain.rollback(migrated, 3, 1)`，断言深比较等于原始 fixture。
4. **完整性验证**：对原始 fixture 与回滚结果求 `hashCanonicalJson`，断言相等——证明迁移+回滚没有丢弃、重排或篡改任何数据。
5. **fail-closed 验证**：生产空链 `configMigrationChain.size === 0`，`applyConfigMigrations(v1, 1, 2)` 抛 `MIGRATION_PATH_MISSING`；`CONFIG_MIGRATION_MISSING` 错误码与固定文案可读。

框架单元测试：`test/application/migration/migration-chain.test.ts` 覆盖连续迁移、恒等、部分回滚、往返不破坏数据、不修改输入、缺边/方向/非法注册的 fail-closed。

---

## 4. 验证方式

```bash
pnpm build && pnpm vitest run
```

- `pnpm build`：`tsc -b` 编译通过（含新增 `migration-chain.ts`、`migrations.ts` 与 `schema.ts`/`config-files.ts`/`configuration.ts` 改动），TUI bundle 正常生成。
- `pnpm vitest run`：全量测试通过；新增 16 个用例（框架 10 + 演练 6）。
- 类型检查（补充）：`pnpm typecheck`（`tsc -p tsconfig.test.json --noEmit`）通过，覆盖新测试文件的严格类型（`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`）。

---

## 5. 风险点与如实记录的缺口

- **config 的 `< current` 分支当前不可达**（`current = 1`）。这是 1.0 冻结后第一个真实迁移的接线，不构成当前行为；演练通过 `applyConfigMigrations` 注入链证明其正确，而非通过真实磁盘数据触发。
- **journal manifest 的 v1→v2 仍是写入时就地升级**，未纳入新框架，也无回滚演练；它属于既有行为，本阶段未改写存储（遵守「不重写存储」约束）。未来若 journal 需要更复杂的版本迁移，可复用 `MigrationChain` 做加载时迁移。
- **未做写盘迁移**：符合 ADR-0016——写盘迁移必须先具备 backup/原子替换/回滚，且应由显式命令触发；本阶段只交付内存前向迁移与回滚演练。1.0 冻结后若改格式须升 v2、补真实迁移步骤与写盘级 backup/原子替换/回滚演练。
- **演练链是构造的**：beta 阶段未发生真实 schema 迁移，没有真实旧数据，演练链的 v1→v2→v3 是对 1.0 冻结后格式演进的合理模拟，不是已发布格式的历史。

## 6. 复审条件

- 1.0 冻结后需要变更已发布格式（引入真实 v2 与迁移步骤），届时把 `configMigrationChain` 从空链变为真实注册，并补充真实旧版本 fixture 的演练。
- 需要启用磁盘迁移时，补齐 backup/原子替换/回滚与发布矩阵验证（ADR-0016 复审条件）。
- journal/SQLite 需要加载时多版本迁移时，评估复用 `MigrationChain`。
