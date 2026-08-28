# 阶段 0 调查：工具链与 npm 包身份

## 调查日期

2026-08-27

## 包身份

### 产品与命令

- 产品名：Nexora Code
- 终端命令：`nexora`
- npm 组织：`@nexora-codeworks`，由用户在 npm 网页创建并确认成功
- npm 包：`@nexora-codeworks/nexora-code`
- 私有测试包：`@nexora-codeworks/testkit`

### Registry 调查

- 无 scope 的 `nexora` 已被占用：`nexora@0.0.4`，是无关的 UI library。
- `nexora-code` 已被占用：`nexora-code@1.0.7`。
- `@nexora-codeworks/nexora-code` 在调查时返回 registry `E404`，尚未发布。
- 当前终端未登录 npm，`npm whoami` 返回 `ENEEDAUTH`，因此无法通过 CLI 验证组织成员权限；发布阶段必须在登录或 OIDC 配置后重新验证。
- 网页 scope 页面在空组织状态下返回 not found，不能据此否定用户已创建组织的确认。

包名“当前未发布”不是永久占位保证。真正的发布权由 npm 组织成员权限决定，并在发布阶段重新验证。

## 运行时基线

| 项目 | 版本/约束 | 证据 |
| --- | --- | --- |
| 最低 Node.js | `22.13.1` | 用户明确要求，本机当前为 `v22.13.1` |
| 当前 LTS 验证线 | `24.20.0`，Krypton | Node 官方发布索引，2026-08-27 查询 |
| npm | 本机 `10.9.2` | 本机命令输出 |
| Corepack | 本机 `0.30.0` | 本机命令输出 |
| pnpm | `11.24.0` | npm registry 查询；固定完整 integrity |
| TypeScript | `7.0.2` | npm registry `latest`，要求 Node `>=16.20.0` |
| Node types | `22.20.1` | 以最低支持的 Node 22 API surface 为编译基线 |

## pnpm 固定方式

根 `package.json` 使用：

```json
{
  "packageManager": "pnpm@11.24.0+sha512-vSfjRel23LC+C3oSKCF7BJqBfiGx81XJDb59xGZxiVqLwebQbCRVRQXqk+oLRfSJon7Bv7yN5qlln8oPFvoAAA=="
}
```

Nexora 通过根 `package.json#packageManager` 固定 pnpm。进入 Nexora 目录后直接运行 `pnpm --version` 返回 `11.24.0`，后续本地命令统一直接使用 `pnpm install`、`pnpm build` 和 `pnpm test`。项目不依赖用户在其他目录看到的 pnpm 版本，也不把 Corepack 作为当前实现前提。CI 只需确保实际执行的 pnpm 与 `packageManager` 声明一致。

## Workspace 身份

```text
nexora-code-workspace        private root
├── @nexora-codeworks/nexora-code   唯一公开包
└── @nexora-codeworks/testkit       private testkit
```

三个 manifest 都声明：

```json
{
  "engines": {
    "node": ">=22.13.1"
  }
}
```

## 约束与后续验证

- TypeScript 7.0.2 先作为基线；Ink、OpenAI、Vitest、ESLint 等兼容性由后续组验证。出现真实阻塞证据时，通过 ADR 更新版本，而不是静默漂移。
- `@types/node` 固定 Node 22 major，避免编译时意外使用只存在于更高运行时的 API。
- Node 22.13.1 是每次发布必须通过的最低版本；当前 LTS 也是 CI 验证线。
- 当前组不安装 Ink、OpenAI、SQLite、Execa 或 Agent 业务依赖。
- npm 登录、组织权限和 OIDC Trusted Publishing 在供应链/发布组重新验证。
