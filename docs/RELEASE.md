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

`pnpm check` 已包含 `verify:pack`，所以默认 CI 每次都会跑元数据与打包门槛；`--release` 是发布前额外的一档，当前**预期失败**，因为版本仍是 `0.0.0` 且尚未选择 license。

## 仍需人工决定的事

1. **License**：仓库与包都没有 `LICENSE`。这是一个法律决定，代码无法代替；决定后需要：
   - 在仓库根添加 `LICENSE`；
   - 在 `packages/nexora/package.json` 写入 SPDX 标识符；
   - 把 `packages/nexora/README.md` 的 "Release state" 段落更新为已发布状态。
2. **首个版本号**：`0.1.0` 或 `0.0.1` 取决于是否宣称 Alpha；版本变更必须同时更新 ROADMAP 的阶段状态。
3. **CHANGELOG**：仓库尚无 CHANGELOG；首个发布前需要一个从提交历史生成的版本条目（人工整理的说明优于脚本输出）。

## 仓库外需要配置的部分

1. **npm trusted publisher（OIDC）**：在 npmjs.com 的包设置里绑定 GitHub 仓库、workflow 文件名与 environment。绑定后 CI 可用 `id-token: write` 发布，无需长期 token。
2. **发布 workflow**：现有 `.github/workflows/ci.yml` 只做校验。新增发布 workflow 时必须：
   - 固定 action 的 commit SHA（与现有 workflow 一致，禁止 tag 引用）；
   - `permissions: id-token: write`（仅发布 job），其余 job 保持 `contents: read`；
   - 先在矩阵全部通过后，再在单一 job 执行 `npm publish --provenance --access public`；
   - 通过 `environment` 保护发布 job（需要人工批准）。
3. **SBOM 归档**：发布 workflow 应上传 `.cache/release/*.sbom.cdx.json` 作为 artifact，并在 GitHub Release 中附带。上传 action 同样必须固定 SHA；在固定前不要启用。

## 发布命令（在 CI 中执行）

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm verify:pack -- --release
cd packages/nexora
npm publish --provenance --access public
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
- 发布后 smoke：从 registry 安装三个平台并运行 `--version`、`--help`、`config schema`。
- live OpenAI smoke 与发布矩阵证据。
