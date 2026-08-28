# Tokenizer Timebox

## 状态

阶段 0 结论已接受。GitHub Actions run `33180866893` 已完成双 Node/三平台回归；未选 tokenizer 依赖和一次性可执行 spike 已移除，本文保留比较证据。

## 候选

比较：

- `gpt-tokenizer@4.0.0` 的纯 JavaScript `o200k_base`；
- `tiktoken@1.0.22` 的 WASM `o200k_base`；
- 不依赖模型表的 UTF-8 byte heuristic。

英文、CJK、TypeScript、emoji 和 whitespace corpus 上，两种 exact tokenizer 的结果完全一致。UTF-8 byte 数在这些 `o200k_base` fixture 上高于 exact token 数，但这只验证已知 byte-level BPE corpus，不能推广为任意未知 tokenizer 的数学上界。

安装体积：

- `gpt-tokenizer` unpacked 约 27.2 MB；
- `tiktoken` unpacked 约 23.6 MB。

## 决策边界

1. **请求前预算**：使用有界本地 estimate，加上 output、tool schema、tool result 与安全 reserve；estimate 不是账单或 exact usage。
2. **请求后统计**：以 Provider 返回的 exact usage 为准，不用本地 tokenizer 覆盖。
3. **未知模型**：byte heuristic 只能与额外 safety factor、较低软阈值和输入硬上限一起使用，且必须标记为不精确；它不能单独证明请求一定落在 context window 内。接近阈值时提前 compact 或 fail closed，并保留 Provider context-limit 错误处理。
4. **已知 OpenAI encoding**：阶段 4 若上下文利用率证明需要 exact preflight，优先考虑纯 JS、按 encoding 定向导入的 `gpt-tokenizer`；在此之前不把 20+ MB tokenizer 加入公开 runtime。
5. **WASM 候选**：当前没有精度优势，却增加 WASM 加载与分发面，不选择 `tiktoken` 作为默认。

## 限制

- token count 还需包含 message framing、tools、images 和 Provider-specific hidden overhead；字符串 encoding 相等不代表完整 request token 相等。
- byte heuristic 不是未知 tokenizer 的数学上界，只能配合 safety factor、较低软阈值和输入硬上限使用，不能长期替代受控 encoding 与可观测的预算调优。
- 模型与 encoding 映射会变化，不能根据模型名字静默猜测；映射必须来自受控 model metadata。
- 比较完成后已移除两个 tokenizer dev dependency；正式 ContextManager 只有在观测证明 exact preflight 必要时才重新引入候选。
