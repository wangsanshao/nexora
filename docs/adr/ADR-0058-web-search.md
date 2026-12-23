# ADR-0058：联网搜索（Web Search）能力架构——厂商原生优先 + 通用兜底

## 状态

Proposed

**实现与验证更新（2026-12-23）**：多厂商路径已落地并通过不联网定向测试（`packages/nexora/test/adapters/web`、`test/application/web` 共 9 个测试文件 129 项通过）：DeepSeek legacy active、tokenlink hosted、Kimi/GLM active（search+fetch）、StepFun active（search-only）、MiniMax hosted（Beta，复用 `openai-responses` hosted 路径）。**仍维持 Proposed**：通用兜底（Tavily/Brave/SearXNG）、WSA 适配器、Qwen/Gemini 原生路径、hosted citations/annotations 与 `pause_turn` 续跑、模型切换时的动态工具后端重路由尚未实现或验证；需负责人确认收口范围后再升 Accepted。

## 背景

Coding Agent 需要联网获取实时信息（最新 API 文档、依赖变更、错误排查、新闻/行情等时效性事实）。联网搜索的本质是两件独立的事：

1. **web_search**：在网页索引中「发现候选 URL」，返回相关 URL + 摘要；
2. **web_fetch / web_extract**：读取「选中的具体页面」，剥离样式/导航/广告后转成 Markdown/文本。

业界现状（2026-12 调研）：

- Claude Code 的 `WebSearch`/`WebFetch` 与 Codex 的 `web_search` 都是**绑厂商服务端**的 server-side tool：搜索、索引、排序全部发生在模型厂商云端，换一个模型（Gemini/DeepSeek/本地模型）这些工具即失效。
- 因此社区出现大量「`codex-*-search-mcp`」插件，每个厂商的搜索靠一个 MCP server 手动接入，**碎片化**（换一次模型重新折腾一次）。
- 主流模型厂商几乎都自带了搜索能力（见「厂商清单」），只有少数（Cohere、Meta Llama 开源权重、本地模型）没有；Mistral 的原生搜索只存在于 Agents/Conversations API，Chat Completions 不可用。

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
| `tokenlink`（openai-responses） | Tokenlink hosted `web_search`（已确认，需 provider 配置 `webSearch.mode = "hosted"`；citations/独立 API 待核实） | server-side tool |
| `kimi` / `glm` / `stepfun`（openai-chat 等） | 厂商主动 API（`webSearch: { mode: "active", backend: "kimi" \| "glm" \| "stepfun" }`；StepFun 仅 search） | 主动 API（Kimi/GLM search + fetch；StepFun search-only） |
| `minimax`（openai-responses） | MiniMax hosted `web_search`（`webSearch.mode = "hosted"`；Server Tools Beta） | server-side tool |
| 未来 wsa / qwen / 本地模型 | 对应厂商 API 或兜底（`wsa` backend 枚举已预留，适配器待实现） | 主动 API / 兜底 |

### 4. 厂商原生搜索清单（2026-12-21 复核）

> 全量逐家字段、端点、请求/响应、计费、风险与待核实项见 `docs/spikes/web-search-vendors.md`；本表仅保留摘要。

| 厂商 | 搜索 | 形态 |
|------|------|------|
| OpenAI | ✅ | `web_search`（Responses API server-side tool，`web_search_preview` 为 legacy），$10/1,000 调用 + token |
| Anthropic | ✅ | `web_search_20250305` / `20260209` / `20260318`（Messages API server tool）+ `web_fetch`，$10/1,000 搜索 + token |
| Google Gemini | ✅ | `google_search`（Interactions API grounding），Gemini 3+ 5,000 次/月免费（共享）后 $14/1,000 查询；另有 `url_context` |
| DeepSeek | ✅ | 独立 `/v1/tools/search` + `/v1/tools/fetch`（5 元/1,000 成功请求，复用模型 key）；另有 server-side `deepseek_web_search` / `deepseek_read_url`（免费仅 token） |
| GLM 智谱 | ✅ | 独立 `POST /paas/v4/web_search` + `/paas/v4/reader`（已接入 active 后端，可配置 `searchEngine`）；Chat 内置 `web_search`；¥0.01~0.05/次（Reader 单价待核实） |
| MiniMax | ✅ | Server Tools `web_search`（Beta，Anthropic `web_search_20250305` / Responses `web_search`；已通过 `openai-responses` hosted 路径接入，¥0.03/次） |
| Step 阶跃星辰 | ✅ | 独立 `POST /v1/search`（0.04 元/次，已接入 active 后端，仅 search 无 fetch）+ StepSearch MCP（含 `web_fetch`） |
| Qwen 通义千问 | ✅ | Chat `enable_search` + Responses/Anthropic `web_search`（3~4 元/千次，前 2,000 次一次性免费，15 RPS） |
| Perplexity | ✅ | 独立 `POST /search`（$5/1,000 标准、$1/1,000 fast）；Sonar/Agent 为答案引擎 |
| xAI Grok | ✅ | Responses API `web_search`（$5/1,000 calls）；旧 Chat Completions live search 仍存在 |
| Kimi / Moonshot | ✅ | 独立 `/v1/tools/search(_pro)` + `/v1/tools/fetch`（已接入 active 后端；¥0.01~0.015/次）；Responses `web_search`（¥0.03/次） |
| Microsoft Copilot / Foundry | ✅ | Web IQ 独立 API `/v3/search/web`（$7/1,000）+ `/v3/browse`（$1/1,000）；Foundry Grounding with Bing（$14/1,000，结果不直出给应用）；消费端 Copilot 无公开 API |
| Mistral | ✅（仅 Agents/Conversations API） | 内置 `web_search` / `web_search_premium`，**不支持 Chat Completions**；价格待核实，现有 provider kind 暂不适配 |
| tokenlink（腾讯混元） | ✅（网关实测） | Responses API `tools:[{"type":"web_search"}]` 可执行搜索（返回 `web_search_call`）；非流式未见 `annotations`/`url_citation`，流式、`search_source`/`search_context_size` 透传、计费与独立 search/fetch API 待核实；详见 `docs/spikes/tokenlink-hunyuan-web-search.md` |

兜底类（当前不做原生接入）：Cohere（v2 无内置搜索，v1 connector 已弃用）、Meta Llama（开源权重）、本地模型、第三方中转。腾讯混元系另有独立 search API「腾讯云 WSA 元宝搜索（SearchPro）」（无独立 fetch，计费口径待核实）与端到端「元宝联网问答 Agent」（非工具形态，计费待核实），见 `docs/spikes/tokenlink-hunyuan-web-search.md`。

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
- **tokenlink 待定项**：已确认（2026-12-22 实测）tokenlink 网关 `/openapi/v1/responses` 接受并执行 `tools:[{"type":"web_search"}]`，返回 `web_search_call` 与 `usage.tool_usage.web_search_call`；但非流式未返回结构化 citations（`annotations`），流式行为、搜索参数透传、网关计费/开通开关与独立 search/fetch API 仍待核实，详见 `docs/spikes/tokenlink-hunyuan-web-search.md`。

## 验证

一期已完成（2026-12），contract tests 不真联网通过：

- **抽象**：`WebSearchBackend` 端口（`packages/nexora/src/ports/web-search.ts`）落地，`search()`/`fetch()` + 能力声明，同时容纳「主动 API」与「server-side tool」两种形态。
- **DeepSeek 后端**：`DeepSeekWebSearchBackend`（`packages/nexora/src/adapters/web/deepseek-web-search.ts`）实现「主动 API」形态，调 `POST /v1/tools/search` 与 `POST /v1/tools/fetch`，复用 `DEEPSEEK_API_KEY`，走内置 `fetch`（`bounded-fetch`），无新增运行时依赖。
- **工具**：`web_search` / `web_fetch`（`sideEffect: "read"`）已注册进 tool registry，仅在 `--allow-web-search`（或用户配置 `allowWebSearch: true`）开启时暴露。
- **开关**：`--allow-web-search` 为出站确认，可由 CLI flag 给出或由用户配置持久化（`allowWebSearch: true`，类比 `allowMcpNetwork`）；项目配置不能授予（`CONFIG_POLICY_VIOLATION`）。
- **安全**：URL 约束（http/https、无内嵌凭据）、内容上限（正文/摘要截断）、来源标注（`[source: url]` / URL 回显）、成本上限（每轮 search≤5 / fetch≤10）、redaction（网页内容不进日志/遥测/公开 JSONL）。
- **路由**：`resolveWebSearch` 已改为纯路由 `application/web/web-search-route.ts`：支持 `active`（按 provider 配置的 `backend` 与凭据路由到主动 API）与 `hosted`（`openai-responses` + `webSearch.mode="hosted"`）；未声明/未实现时 fail-closed 报 `web_search_unavailable_for_provider` / `web_search_backend_unavailable`。`deepseek` provider 无 `webSearch` 时保持 legacy 自动路由。
- **多厂商基础层（2026-12-23）**：`providers.<name>.webSearch` 支持 `{ mode: "active", backend: "deepseek"|"kimi"|"glm"|"stepfun"|"wsa", baseUrl?, searchEngine?, category? }` 与既有 `{ mode: "hosted" }`；`WebSearchBackend` 增加 `capabilities: { search: true, fetch: boolean }`，search-only 后端不注册 `web_fetch`；抽取 `adapters/web/http-web-search.ts` 公共 HTTP/错误/截断 helper 与 `search-backend-registry.ts` 注册点，DeepSeek 适配器已完成重构且行为回归一致。
- **Kimi 后端（2026-12-23）**：`kimi-web-search.ts` 接入 `POST /v1/tools/search`（`text_query`/`limit`）与 `POST /v1/tools/fetch`（Markdown），`capabilities.fetch=true`，复用 provider 凭据（`MOONSHOT_API_KEY`），默认 baseUrl `https://api.moonshot.cn`，支持 `webSearch.baseUrl` 覆盖。
- **GLM 后端（2026-12-23）**：`glm-web-search.ts` 接入 `POST /web_search` + `/reader`，`capabilities.fetch=true`，支持可选 `searchEngine`（`search_std` 默认 / `search_pro` / `search_pro_sogou` / `search_pro_quark`），默认 baseUrl `https://open.bigmodel.cn/api/paas/v4`，支持 `webSearch.baseUrl` 覆盖；`search_result.content` 映射为 `snippet`。
- **StepFun 后端（2026-12-23）**：`stepfun-web-search.ts` 接入 `POST /v1/search`，支持可选严格枚举 `category`（`programming`/`research`/`gov`/`business`），`capabilities={ search: true, fetch: false }`，仅注册 `web_search` 不注册 `web_fetch`；默认 baseUrl `https://api.stepfun.com`，支持 `webSearch.baseUrl` 覆盖（兼容以 `/v1` 结尾的 baseUrl）。
- **MiniMax hosted 路径（2026-12-23）**：复用通用 `openai-responses` hosted `web_search`（provider 配置 `webSearch: { mode: "hosted" }`，如 `baseUrl: https://api.minimax.cn/v1` + `MINIMAX_API_KEY`）；不注册本地 web 工具；mapper 显式安全忽略 `response.web_search_call.*` 事件并锁定 MiniMax 形状的 `web_search_call`/annotations/`usage.tool_usage` 测试。限制：Server Tools 为 Beta；`pause_turn` 多轮续跑未实现（当前映射为终止失败）；结构化 citations 未展示；国际站与真实计费待实测。
- **tokenlink hosted server-side 接入（2026-12-22）**：`tokenlink`（hy4 / hy4-flash）在 provider 配置 `webSearch: { mode: "hosted" }` 后，开启 `--allow-web-search` / 用户配置 `allowWebSearch: true` 时向响应请求的 `tools` 追加 `{"type":"web_search"}`，不注册本地 `web_search` / `web_fetch` 工具；未声明 hosted 的其他 provider 仍报 `web_search_unavailable_for_provider`。待确认/限制：非流式暂未返回 `annotations`（来源靠正文链接）；`search_source` / `search_context_size` 暂不透传；Phase 1 不支持 `web_fetch`；费用按 TokenHub 口径约 7/12 元/千次（需网关确认）；后续基于 `usage.tool_usage.web_search_call` 做预算控制与可观测性。
- **contract tests**：`web-search-tool.test.ts` / `web-fetch-tool.test.ts` / `provider-runtime.test.ts` 覆盖路由选择、URL 约束、次数上限、来源标注与错误码映射，全部不真联网。
- **全量调研（2026-12-21）**：`docs/spikes/web-search-vendors.md` 逐家核对官方文档，给出总表、A 类主动 API 优先顺序（Kimi、GLM → StepFun/Perplexity/Microsoft Web IQ）、B 类 server-side tool 排期（OpenAI、Anthropic → xAI、MiniMax、Qwen → Gemini；Mistral 暂缓）与不推荐接入项。
- **tokenlink（腾讯混元）专项调研（2026-12-22）**：`docs/spikes/tokenlink-hunyuan-web-search.md` 核对 TokenHub 联网搜索（hy4/hy4-flash 支持 Responses `tools:[{"type":"web_search"}]`，7/12 元/千次）、混元旧版 `EnableEnhancement`/`SearchInfo`、WSA 元宝搜索 SearchPro 独立 API 与元宝联网问答 Agent，并最小化实测 tokenlink 网关已可执行 `web_search` server-side tool；接入建议为 tokenlink 走 B 类 `openai-responses` 扩展，模型无关检索走 WSA 适配器（`fetch` 缺独立端点）。

尚未完成（因此维持 Proposed，未升 Accepted）：通用兜底（Tavily / Brave / SearXNG）、active 后端的 WSA（适配器未实现）、hosted/server-side tool 形态的 OpenAI / Anthropic / Qwen 及 Google Gemini（需新 provider kind）；MiniMax 的 `pause_turn` 续跑/citations 与模型切换时的动态工具后端重路由也留待后续评估。

## 复审条件

- 某厂商的搜索 API 形态/计费变化（尤其是 server-side tool 的声明格式）。
- 新增 provider 时评估其搜索能力，决定归入「厂商原生」还是「兜底」。
- tokenlink（腾讯混元）网关搜索能力/计费变化（已确认 hosted `web_search`；citations/annotations 返回、`search_source` / `search_context_size` 透传、计费口径（TokenHub 约 7/12 元/千次）与 `web_fetch` 缺失是否需要 Phase 2 补齐，详见 `docs/spikes/tokenlink-hunyuan-web-search.md` 待核实清单）。
- 浏览器自动化（browser use）需求出现时，独立 ADR。
