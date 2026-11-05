# @nexora-codeworks/nexora-code

A production-grade coding agent CLI. The published package exposes the `nexora`
executable plus two public subpaths:

- `@nexora-codeworks/nexora-code/jsonl/v1` — the stable-candidate JSONL event
  contract (`nexora protocol schema jsonl` prints the machine-readable schema).
- `@nexora-codeworks/nexora-code/app-server/experimental` — the experimental
  JSON-RPC app-server, which does not promise cross-revision compatibility.

Everything else under `dist/` is internal and intentionally not exported.

## Requirements

Node.js 22.13.1 or newer. The package has no runtime dependencies.

## Install

```bash
npm install --global @nexora-codeworks/nexora-code
nexora --help
```

Default behavior is offline (`scripted`/`fake`). Real model access requires an
explicit provider, an explicit model ID and per-invocation network consent:

```bash
nexora exec --provider openai --model <id> --allow-model-network --workspace <path> "task"
```

## Documentation

Architecture, decisions and the roadmap live in the repository:

- https://github.com/wangsanshao/nexora/blob/main/README.md
- https://github.com/wangsanshao/nexora/tree/main/docs

## Release state

The package is not published yet. `pnpm verify:pack` proves the tarball installs
offline with an empty cache; `pnpm verify:pack -- --release` is the
pre-publish gate and additionally requires a real version, a license and this
README.
