# ADR-0026：npm OIDC、Provenance 与供应链

## 状态

Accepted

阶段 0 接受发布架构与安全门槛；GitHub 私有仓库、固定 action SHA、六格 pack/install 和依赖脚本默认拒绝已验证。npm Trusted Publishing、provenance、SBOM、protected release environment 和 registry 发布后 smoke 是阶段 8 的发布实现门槛，不阻塞阶段 0 架构收口，也不得在完成前发布正式版本。

## 背景

Nexora 通过 npm 发布可执行 CLI。发布链需要防止：

- 未预期文件、测试 fixture、spike、源码或 secret 进入 tarball；
- dependency lifecycle script 任意执行；
- CI action 浮动 tag 被替换；
- 长期 npm token 泄漏；
- provenance、版本、commit 和 tarball 不一致；
- native optional package 在部分平台缺失或被替换。

## 决策

### 单一发布物

只有 `@nexora-codeworks/nexora-code` 可公开发布。根 workspace 和 testkit 必须 private。公开 package 使用 `files` allowlist，JavaScript imports 默认由 `exports: {}` 封闭，只暴露 `nexora` bin。

`npm pack --json` 必须验证：

- 只包含 package manifest 与允许的 `dist/**`；
- 不含 src/test/spikes/testkit；
- 必需 bin 存在；
- package name、version、engines 和 bin 映射正确；
- 压缩 tarball ≤ 5 MiB；
- unpacked package ≤ 20 MiB；
- 单文件 ≤ 5 MiB；
- 安装后内部路径返回 `ERR_PACKAGE_PATH_NOT_EXPORTED`；
- 安装后的 help/version 正确。

大小阈值是初始安全上限，不是永久产品预算；提高必须有独立 review 和发布理由。

### 受控依赖集（阶段 7 起，阶段 9 扩展）

"零运行时依赖"不再是合同。当前运行时依赖是**精确 allowlist**，四项：

| 包 | 版本 | 许可证 | 引入原因 |
|---|---|---|---|
| `@modelcontextprotocol/sdk` | 1.32.2 | MIT | MCP 客户端（ADR-0044）|
| `ajv` | 8.20.0 | MIT | MCP 参数校验（ADR-0044）|
| `openai` | 7.51.0 | Apache-2.0 | Responses 与 Chat Completions 传输（ADR-0045）|
| `@anthropic-ai/sdk` | 1.5.0 | Apache-2.0 | Anthropic Messages 传输（ADR-0045）|

规则：

1. `package.json`、`scripts/release-metadata.mjs` 的 `runtimeDependencies` 与本文必须逐项一致，任何不一致都被 `verify-pack` 拒绝；顺序按 package.json（安装清单按 JSON 比较）。
2. 每个依赖必须在 ADR 里写明：为什么不能自实现、许可证、安装体积与替代方案。
3. 许可证白名单为 `Apache-2.0`、`BSD-2-Clause`、`BSD-3-Clause`、`ISC`、`MIT`、`Unlicense`；`verify-pack` 遍历安装树逐包断言，copyleft 或缺失许可证直接失败。扩展该列表是 ADR 变更，不是常规编辑。
4. `optionalDependencies` 与 `peerDependencies` 必须为空；禁止 postinstall 下载二进制。
5. 空缓存离线安装已降级为"联网预取后离线重装"，SBOM 列出每个运行时依赖的 purl（不是零组件）。
6. 安装体积是已知代价：两个 Provider SDK 让 `node_modules` 从 242 MB 增到 307 MB（+65 MB，实测）。该增量已被接受（ADR-0045），发布说明必须写明。

导入边界不变：依赖只在 adapter 内使用，端口层不出现 SDK 类型。

### 阶段 6 已实现的元数据与 provenance 前置门槛

`scripts/release-metadata.mjs` 把下列约束变成可执行断言，`scripts/verify-pack.mjs` 在打包前后各调用一次：

- 身份：name、semver、description、repository（`type: git`、精确 URL、`directory: packages/nexora`）、homepage、bugs、至少三个小写 keywords。
- 发布意图：`publishConfig.access: "public"` 与 `publishConfig.provenance: true` 必须显式存在；缺失即失败，避免"忘记开 provenance 也能发布"。
- 表面：`files` 只能是 `["dist"]`，`exports` 只能是 `./jsonl/v1` 与 `./app-server/experimental`；`dependencies` 必须**恰好等于** `runtimeDependencies`，`optionalDependencies`/`peerDependencies` 必须为空。
- tarball：只允许 `package.json`、`README.md`、`LICENSE*` 与 `dist/**`；包内 README 存在时必须在 tarball 中。
- 发布档（`--release`）：版本不能是 `0.0.0`、`license` 必须是 SPDX 标识符、包内 `README.md` 必须存在。默认档允许占位版本，因此 CI 每次都能跑；发布档是发布前的人工门槛。
- SBOM：每次验证生成 `.cache/release/<name>-<version>.sbom.cdx.json`（CycloneDX 1.5、每个运行时依赖一条 purl、tarball SHA-256），并在脚本内断言 hash 与打包产物的 hash 一致。
- 许可证：遍历安装后的 `node_modules`，逐包断言许可证在 allowlist 内，并打印被检查的包数量。

这些门槛不改变"阶段 8 才真正发布"的结论：OIDC trusted publisher、发布 workflow、SBOM 归档/attestation 与发布后 smoke 仍未建立，见 [RELEASE.md](../RELEASE.md)。


### Dependency lifecycle scripts

pnpm 默认不信任依赖 build script。阶段 0 仅精确允许 `better-sqlite3` 候选执行 build，用于 SQLite 对比；不允许通配。ADR-0018 接受并移除未选 candidate 后，应删除不再需要的 allowBuilds 条目。

正式 runtime dependency 若需要 install script，必须：

- 单独 ADR/升级 PR；
- lockfile 和发布来源审查；
- 三平台双 Node clean install；
- install script 被阻止时提供真实失败诊断；
- 不宣称应用启动后自动虚假降级。

### CI action 与权限

GitHub Actions 使用审核过的完整 commit SHA，不使用浮动 tag。默认 `permissions: contents: read`，发布 job 才按最小范围增加 OIDC `id-token: write`。

### npm 发布认证

正式发布使用 npm Trusted Publishing/OIDC，不保存长期 npm automation token。发布 environment 必须有保护规则和审批；PR/fork job 不获得发布权限。

### Provenance、SBOM 和版本绑定

Release 必须：

1. 从受保护 tag/commit 的 clean checkout 构建；
2. frozen install、全测试、pack allowlist 和 clean install；
3. 生成 npm provenance；
4. 生成依赖/license SBOM；
5. 校验 package version、Git tag、commit 和 provenance subject；
6. 发布后从 registry 下载 tarball，再运行 help/version 和完整性 smoke；
7. 保存不可变 release evidence。

## 替代方案

### 长期 npm token 存在 CI secret

未采用。Secret 可被错误 workflow、依赖或维护者环境泄漏，且难以绑定特定仓库与 workflow。

### 使用浮动 GitHub Action tag

未采用。Tag 可移动，不能形成可复现供应链证据。

### 只依赖 package `files`

未采用。需要对实际 tarball 做 allowlist、大小和安装验证，防止构建产物漂移。

### 允许所有依赖 build scripts

未采用。它把 install 阶段变成未经审核的任意代码执行。

## 后果

- 发布链可审计并减少长期 secret；
- action、dependency 和 native candidate 升级需要更多 review；
- tarball 大小和 exports 边界可自动防回归；
- 当前尚无真实 npm/OIDC release 证据，因此禁止正式发布；该缺口是阶段 8 实现门槛，不改变阶段 0 对供应链架构的 Accepted 状态。

## 验证

阶段 0 已验证 tarball、六格 install、action SHA 和 build-script policy。以下项目是阶段 8 正式发布前的强制门槛：

1. 真实 GitHub repository 与 protected release environment；
2. npm Trusted Publishing 绑定精确 repository/workflow/environment；
3. fork/PR 无发布权限；
4. action SHA 审计和依赖更新流程；
5. 三平台双 Node pack/clean install；
6. provenance subject 与 tag/commit/package 校验；
7. SBOM 与许可证断言（安装树逐包检查）；依赖升级审计；
8. 发布后 registry tarball smoke；
9. 回滚/撤回流程演练；
10. 无长期 npm token。

## 复审条件

- CI/provider 或 npm Trusted Publishing 机制变化；
- 新增公开包、native runtime dependency 或 install script；
- tarball 阈值、bundling 或 package exports 变化；
- 受控依赖集新增成员、许可证白名单扩展或安装体积显著变化；
- provenance/SBOM 标准变化；
- 发生依赖投毒、action compromise、secret 泄漏或错误发布。
