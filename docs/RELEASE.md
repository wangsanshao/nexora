# 发布与 provenance 门槛

本文件是"pack 元数据与 provenance"从开发移交到发布的清单。它只描述现在已经可执行的门槛，以及仍需人工决定或仓库外配置的部分。

## 现在自动化的部分

| 门槛 | 命令 | 失败即阻止 |
| --- | --- | --- |
| 包元数据完整性 | `pnpm verify:pack`（内部调用 `scripts/release-metadata.mjs`） | name/version/description、repository/bugs/homepage、keywords、engines、`publishConfig.access`、`publishConfig.provenance: true`、`files`、`exports` 白名单、运行时依赖为空 |
| 离线可安装 | 同上 | 空缓存 `npm install --offline`、bin/exports/TUI bundle/CLI `--help`/`--version`/`config schema` |
| tarball 内容 | 同上 | 只允许 `package.json`、`README.md`、`LICENSE*`、`dist/**`；拒绝 `src/`、`test/`、testkit |
| SBOM | 同上 | 生成 `.cache/release/<name>-<version>.sbom.cdx.json`（CycloneDX 1.5、零运行时组件、tarball SHA-256） |
| 发布前附加检查 | `pnpm verify:pack -- --release` | 版本不是 `0.0.0`、`license` 是 SPDX 标识符、包内 `README.md` 存在 |
| 跨平台 | GitHub Actions `check`（3 OS × 2 Node） | `pnpm check` 全绿，`spike:keychain --write-test` |
| 安装/运行/卸载 smoke | `pnpm smoke:install` | 从本地 tarball 安装、跑 `--version`/`--help`/`config schema`、`npm uninstall` 后 bin 与包目录消失（支持矩阵"可复现"的本地证据） |
| 发布 workflow 结构 | `pnpm verify:release-workflow`（在 `pnpm check` 内） | 仅 `workflow_dispatch`、`dist-tag` 输入（beta/latest）、顶层 `contents: read`、OIDC 仅限受保护 job、action 固定 SHA、无长期 token、npm ≥ 11.5.1、`--release` 门槛在 publish 之前 |
| 发布请求与重复发布预检 | `.github/workflows/release.yml` 内 `scripts/assert-release-request.mjs` | `confirm` 必须是 `publish`、版本与 `package.json` 完全一致、拒绝 `0.0.0`；目标版本已存在于 npm registry 时以 `release_version_already_published` 提前失败，registry 查询失败以 `release_registry_check_failed` 失败 |

`pnpm benchmark`（`scripts/benchmark.mjs`）不是发布门槛，而是阶段 8 的基线记录工具：它测量 journal append/读取、SQLite 投影与 context 压缩的吞吐，输出可复现的 JSON + 人类可读基线；TUI 渲染帧率因依赖真实终端而跳过。基线用于跨提交对比，不设性能目标。

`pnpm check` 已包含 `verify:release-workflow` 与 `verify:pack`，所以默认 CI 每次都会跑元数据、打包与发布 workflow 结构门槛；`--release` 是发布前额外的一档，当前**预期失败**，因为版本仍是 `0.0.0` 且尚未选择 license。

## 重复发布预检

`release.yml` 的 `Validate the release request and check registry` 步骤在 `Install pnpm`、`Install dependencies`、`pnpm check` 与 `pnpm verify:pack -- --release` 之前运行 `node scripts/assert-release-request.mjs`：

1. 本地校验 `confirm` 必须为 `publish`、`version` 是合法 semver 且不是 `0.0.0`，并且 `INPUT_VERSION` 与 `packages/nexora/package.json` 的 `version` 完全一致；
2. 向 npm registry 查询目标版本（`https://registry.npmjs.org/@nexora-codeworks%2Fnexora-code/<version>`）：
   - HTTP 404：版本尚未发布，继续后续安装、检查与发布；
   - HTTP 200：版本已发布，立即输出固定错误码 `release_version_already_published` 并以非零退出，避免先跑完数分钟 checks 才在 `npm publish` 收到 E403；
   - 其他 HTTP 状态或网络错误：输出固定错误码 `release_registry_check_failed` 并失败，不静默放行。

查询使用 Node 内置 `fetch`，不发送任何 npm token 或 `Authorization` 头，错误信息也不会打印环境变量或凭证。要发布新内容必须提升 `packages/nexora/package.json` 的版本号后重新触发；不要用 `npm unpublish` 绕过。

## 仍需人工决定的事

1. **License**：仓库与包都没有 `LICENSE`。这是一个法律决定，代码无法代替；决定后需要：
   - 在仓库根添加 `LICENSE`；
   - 在 `packages/nexora/package.json` 写入 SPDX 标识符；
   - 把 `packages/nexora/README.md` 的 "Release state" 段落更新为已发布状态。
2. **首个版本号**：`0.1.0` 或 `0.0.1` 取决于是否宣称 Alpha；版本变更必须同时更新 ROADMAP 的阶段状态。
3. **CHANGELOG**：根 [`CHANGELOG.md`](../CHANGELOG.md) 记录按版本的发布变更（Keep a Changelog 风格，版本倒序）；每次发布前需补齐对应版本条目。`docs/CHANGELOG.md` 保留为阶段 6/7 的批次开发历史，不替代发布日志。

## 仓库外需要配置的部分

1. **npm trusted publisher（OIDC）**：在 npmjs.com 的包设置里绑定 GitHub 仓库、workflow 文件名与 environment。绑定后 CI 可用 `id-token: write` 发布，无需长期 token。
2. **发布 workflow**：`.github/workflows/release.yml` 已创建，结构由 `pnpm verify:release-workflow` 守护：
   - 仅 `workflow_dispatch`，要求 `version`、`dist-tag` 与 `confirm=publish` 三个输入；
   - 顶层 `permissions: contents: read`，只有 `publish` job 额外申请 `id-token: write`；
   - 使用 `environment: npm-release`（需要人工批准，且作为 npm trusted publisher 的绑定目标）；
   - action 固定到 commit SHA；先运行 `scripts/assert-release-request.mjs` 校验输入并拒绝已发布版本（`release_version_already_published`），再跑 `pnpm check` 与 `pnpm verify:pack -- --release`；
   - 在 `packages/nexora` 内执行 `npm publish --provenance --access public --tag ${{ inputs.dist-tag }}`，不读取任何长期 token。
   仍需在 npmjs.com 完成 trusted publisher 绑定（仓库 + workflow 文件名 + environment），否则 OIDC 交换会被 registry 拒绝。
3. **SBOM 归档**：workflow 目前只生成并打印 `.cache/release/*.sbom.cdx.json`；上传需要 `actions/upload-artifact` 的固定 SHA，未固定前刻意不启用（`verify:release-workflow` 会拒绝未固定 SHA 的 action）。

## 本地能验证与不能验证的部分

可以在本地验证：

- `pnpm verify:release-workflow`：workflow 的触发方式、权限、action 固定、npm 版本下限、发布门槛顺序。
- `pnpm exec vitest run packages/nexora/test/scripts/assert-release-request.test.ts`：用 mock fetch 覆盖 confirm/版本/`0.0.0`/版本与 `package.json` 不一致/repository 拒绝，以及 `release_version_already_published`、`release_registry_check_failed` 和不发送/不泄露凭证的行为。
- `pnpm verify:pack` 与 `pnpm verify:pack -- --release` 的差异。
- `pnpm benchmark`：本机可复现的基线报告（`--json` 输出结构化数据，`--out` 落盘）。
- `pnpm smoke:install`：本机从 tarball 安装、运行、卸载的完整流程，记录写到 `.cache/release/install-smoke-result.json`。

不能在本地验证，必须在 CI 与 npm 侧完成：

- OIDC token 交换与 registry 接受 trusted publisher；
- `npm publish --provenance` 生成的 attestation 是否可被 `npm audit signatures` 校验；
- 从 registry 重新安装三个平台并运行 `--version`/`--help`（`pnpm smoke:install` 覆盖本地 tarball 的等价流程，三平台 registry 重装仍留给 CI）；
- SBOM 归档到 GitHub Release。

## 发布命令（在 CI 中执行）

发布通过 `.github/workflows/release.yml` 的 `workflow_dispatch` 手动触发，`dist-tag` 输入决定发布到哪个 npm tag：

- 发 beta 版（预发布，version 含 `-` 后缀，如 `0.1.0-beta.0`）：`dist-tag` 选 `beta`
- 发正式版（如 `0.1.0` / `1.0.0`）：`dist-tag` 选 `latest`

workflow 内最终执行：

```bash
# 校验输入并与 packages/nexora/package.json 比对，同时查询 registry 防止重复发布
node scripts/assert-release-request.mjs
pnpm install --frozen-lockfile
pnpm check
pnpm verify:pack -- --release
cd packages/nexora
npm publish --provenance --access public --tag ${{ inputs.dist-tag }}
```

发布后验证：

```bash
npm audit signatures
npm view @nexora-codeworks/nexora-code version dist.integrity
```

`npm audit signatures` 会校验 registry 的 provenance attestation；如果它失败，说明发布不是在受信任的 CI 环境中完成的。

## 不做的事

- 不使用长期 `NPM_TOKEN`，也不在本地手工发布。
- 不在发布包内附带 SBOM（避免改变已验证的 tarball 内容），SBOM 作为 artifact 单独归档。
- 不 `npm unpublish`；发布错误版本使用 `npm deprecate` 并在下一个补丁版本修正。

## 阶段 8 之前的剩余项

- npm OIDC trusted publisher 与发布 workflow 的建立（需要固定 action SHA 与仓库设置权限）。
- SBOM attestation / 签名（当前只有 SHA-256 与 CycloneDX 文档）。
- 发布后 smoke：本地 tarball 的安装/运行/卸载已由 `pnpm smoke:install` 覆盖；从 registry 重新安装三个平台并运行 `--version`、`--help`、`config schema` 仍留给 GitHub Actions 的发布后 job。
- live OpenAI smoke 与发布矩阵证据。
