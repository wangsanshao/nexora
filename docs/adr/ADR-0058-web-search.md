# ADR-0058：联网搜索（Web Search）能力架构——厂商原生优先 + 通用兜底

## 状态

Proposed

## 背景

Coding Agent 需要联网获取实时信息（最新 API 文档、依赖变更、错误排查、新闻/行情等时效性事实）。联网搜索的本质是两件独立的事：

1. **web_search**：在网页索引中「发现候选 URL」，返回相关 URL + 摘要；
2. **web_fetch / web_extract**：读取「选中的具体页面」，剥离样式/导航/广告后转成 Markdown/文本。

业界现状（2026-12 调研）：

- Claude Code 的 `WebSearch`/`WebFetch` 与 Codex 的 `web_search` 都是**绑厂商服务端**的 server-side tool：搜索、索引、排序全部发生在模型厂商云端，换一个模型（Gemini/DeepSeek/本地模型）这些工具即失效。
- 因此社区出现大量「`codex-*-search-mcp`」插件，每个厂商的搜索靠一个 MCP server 手动接入，**碎片化**（换一次模型重新折腾一次）。
- 主流模型厂商几乎都自带了搜索能力（见「厂商清单」），只有少数（Mistral、Cohere、Meta Llama 开源权重、本地模型）没有。

nexora 是多 provider 的 CLI（openai / anthropic / deepseek / tokenlink，未来可扩 glm、step、qwen 等），不能像 Claude Code/Codex 那样把搜索绑死到单一厂商。需要一个**统一抽象 + 按 provider 路由 + 通用兜底**的方案。

## 决策

### 1. 三层架构

```
统一工具层（agent 视角不变）
  web_search(query) / web_fetch(url)
        │
后端抽象层
  WebSearchBackend { search(); fetch(); 能力声明 }
        │  按「当前 provider」路由
后端实现层
  厂商原生（优先）  +  通用兜底（fallback）
```

### 2. 联网搜索的「两种形态」，抽象必须都容纳

| 形态 | 代表 | 机制 | 结果 |
|------|------|------|------|
| **Server-side tool** | OpenAI、Anthropic、MiniMax | 在模型请求里声明 `web_search` 工具，模型自己决定何时搜，厂商服务端执行，结果以 citation 形式自动注入 | 绑死厂商，换模型失效；质量最高 |
| **主动 API** | DeepSeek、GLM、Step、Qwen | nexora 主动调用厂商的独立搜索 HTTP API，结果作为工具返回值交给模型 | 模型无关，任何模型都能用；自己控制传多少内容 |

- Server-side tool 形态：在 `ModelProvider` 请求构造层声明 server-side 工具。
- 主动 API 形态：实现成普通 nexora tool（`sideEffect: "read"`），内部调后端 API（复用 `bounded-fetch`）。

### 3. 路由逻辑

```
resolveWebSearch(当前 provider, 配置):
  1. 厂商有原生搜索 → 用厂商原生（优先，复用该厂商的模型 key）
  2. 厂商无搜索 / 用户显式覆盖 → 通用兜底（Tavily / Brave / SearXNG 之一）
```

映射到 nexora 现有 provider：

| nexora provider | 搜索后端 | 形态 |
|-----------------|---------|------|
| `openai`（openai-responses） | OpenAI `web_search` | server-side tool |
| `anthropic`（anthropic-messages） | Claude `web_search` | server-side tool |
| `deepseek`（openai-chat） | DeepSeek Search/Fetch API | 主动 API |
| `tokenlink`（openai-responses） | 待确认腾讯混元是否提供搜索，否则走兜底 | 待定 |
| 未来 glm/step/qwen/本地模型 | 对应厂商 API 或兜底 | 主动 API / 兜底 |

### 4. 厂商原生搜索清单（2026-12 调研）

| 厂商 | 搜索 | 形态 |
|------|------|------|
| OpenAI | ✅ | `web_search`（Responses API server-side tool），$10/1000 调用 + token |
| Anthropic | ✅ | `web_search`（Messages API server tool），$10/1000 搜索 + token |
| Google Gemini | ✅ | `google_search`（Grounding），5,000 次/月免费 |
| DeepSeek | ✅ | 独立 `/v1/tools/search` + `/v1/tools/fetch`，$0.75/1000 成功请求，复用模型 key |
| GLM 智谱 | ✅ | 内置 `web_search` + 独立 Web Search/Reader API，$0.01/次 |
| MiniMax | ✅ | Server Tools `web_search`（Beta） |
| Step 阶跃星辰 | ✅ | 独立 `/v1/search` + StepSearch MCP |
| Qwen 通义千问 | ✅ | `enable_search`（Chat）+ `web_search` 工具（Responses/Anthropic） |
| Perplexity | ✅ | Sonar（本质是搜索答案引擎） |
| xAI Grok | ✅ | live search |
| Microsoft Copilot | ✅ | 底层 Bing |

无搜索（需兜底）：Mistral、Cohere、Meta Llama（开源权重）、本地模型、第三方中转。

### 5. 通用兜底

| 后端 | 依赖 | 成本 | 适合 |
|------|------|------|------|
| Tavily | 独立 key | 按次/订阅（有免费额度） | AI 友好摘要，最省 token |
| Brave | 独立 key | 按次（有免费额度） | 独立索引，隐私导向 |
| SearXNG | 自托管 | 免费 | 需自己部署运维 |

第一版**只实现抽象接口 + DeepSeek 后端**（用户当前场景即可用），兜底层留接口，等真正有「无搜索模型」需求时再实现具体兜底。

### 6. 安全设计

1. **Prompt injection**：搜索结果/正文是 untrusted，以「带来源引用」（`[source: url]`）形式进入 context，不混入系统提示。
2. **URL 约束**：fetch 只接受 http/https、无用户名/密码；复用 `bounded-fetch`（redirect error、credentials omit、超时）。
3. **成本控制**：per-turn 搜索/抓取次数上限（Anthropic 有 `max_uses`，其余后端自己加 count + 次数上限），防 agent 循环搜索刷账单。
4. **出站确认**：新增 `--allow-web-search` 开关（类比 `--allow-mcp-network`），可由命令行 flag 给出，也可在用户配置持久化 `allowWebSearch: true`；项目配置不能开启。
5. **内容上限**：搜索结果/正文大小上限，超限截断，防 context 爆炸。
6. **redaction**：网页内容不进日志/遥测/公开 JSONL。

### 7. sideEffect 归类

`web_search`/`web_fetch` 归为 `"read"`（只读网页，不产生副作用），**不是** `"network"`（network 目前是 deny，保留给真正的网络副作用）。出站由独立 `--allow-web-search` 开关（或用户配置 `allowWebSearch: true`）控制。

## 替代方案

### 只绑单一厂商（像 Claude Code/Codex）

未采用。nexora 是多 provider，绑死 OpenAI 会在换模型时失效，重蹈 Claude Code/Codex 的碎片化覆辙。

### 只做通用兜底（不接厂商原生）

未采用。厂商原生搜索质量最高、且复用已有模型 key（零额外注册），只用兜底是浪费。且主流厂商都有搜索，兜底只是少数派保险。

### 浏览器自动化（browser use）

未采用（超出本 ADR 范围）。浏览器自动化是第三级能力（登录态/JS 渲染/页面操作），复杂度完全不同，留待独立 ADR。

## 后果

- **成本**：厂商原生搜索各按各的计费（$0.75~$10/1000），且部分厂商结果按 input token 重复计费；需 per-turn 次数上限控制。
- **安全面**：新增一个「不可信网页内容」进入 context 的通道，必须走来源标注 + 内容上限 + redaction。
- **复杂度**：两种形态（server-side tool vs 主动 API）+ 多后端，抽象层要设计得当才能避免碎片化。
- **tokenlink 待定**：腾讯混元是否有搜索 API 未确认，若无则归入兜底。

## 验证

一期已完成（2026-12），contract tests 不真联网通过：

- **抽象**：`WebSearchBackend` 端口（`packages/nexora/src/ports/web-search.ts`）落地，`search()`/`fetch()` + 能力声明，同时容纳「主动 API」与「server-side tool」两种形态。
- **DeepSeek 后端**：`DeepSeekWebSearchBackend`（`packages/nexora/src/adapters/web/deepseek-web-search.ts`）实现「主动 API」形态，调 `POST /v1/tools/search` 与 `POST /v1/tools/fetch`，复用 `DEEPSEEK_API_KEY`，走内置 `fetch`（`bounded-fetch`），无新增运行时依赖。
- **工具**：`web_search` / `web_fetch`（`sideEffect: "read"`）已注册进 tool registry，仅在 `--allow-web-search`（或用户配置 `allowWebSearch: true`）开启时暴露。
- **开关**：`--allow-web-search` 为出站确认，可由 CLI flag 给出或由用户配置持久化（`allowWebSearch: true`，类比 `allowMcpNetwork`）；项目配置不能授予（`CONFIG_POLICY_VIOLATION`）。
- **安全**：URL 约束（http/https、无内嵌凭据）、内容上限（正文/摘要截断）、来源标注（`[source: url]` / URL 回显）、成本上限（每轮 search≤5 / fetch≤10）、redaction（网页内容不进日志/遥测/公开 JSONL）。
- **路由**：`resolveWebSearch` 一期简化为「deepseek provider → DeepSeek 后端」，其余 provider 报可读错误 `web_search_unavailable_for_provider`。
- **contract tests**：`web-search-tool.test.ts` / `web-fetch-tool.test.ts` / `provider-runtime.test.ts` 覆盖路由选择、URL 约束、次数上限、来源标注与错误码映射，全部不真联网。

尚未完成（因此维持 Proposed，未升 Accepted）：通用兜底（Tavily / Brave / SearXNG）、server-side tool 形态（OpenAI / Anthropic）与多 provider 路由。

## 复审条件

- 某厂商的搜索 API 形态/计费变化（尤其是 server-side tool 的声明格式）。
- 新增 provider 时评估其搜索能力，决定归入「厂商原生」还是「兜底」。
- tokenlink（腾讯混元）确认是否提供搜索 API。
- 浏览器自动化（browser use）需求出现时，独立 ADR。
