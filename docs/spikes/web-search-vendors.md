# Web Search 厂商全量调研（供 ADR-0058 接入决策）

- 调研日期：2026-12-21
- 任务：`websearch-vendors-survey`（文档任务，不改业务代码）
- 基线：`main` / `869adbbf9bad7a983ec311f1428864b55e6c5aed`
- 方法：逐家读取官方文档（WebSearch/WebFetch），无法在官方文档确认的字段明确标注「待核实」，不采信二手价格为结论。
- 关联：`docs/adr/ADR-0058-web-search.md`、`packages/nexora/src/ports/web-search.ts`、`packages/nexora/src/adapters/web/deepseek-web-search.ts`、`packages/nexora/src/cli/provider-runtime.ts`、`packages/nexora/src/application/model/provider-registry.ts`

> 说明：本文所有价格、端点、工具版本均以 2026-12-21 官方文档为准。厂商价格与工具版本变动频繁，接入前需回源复核。

---

## 0. 结论摘要（TL;DR）

1. **一期抽象 `WebSearchBackend` 要求同时实现 `search` 与 `fetch`**（`packages/nexora/src/ports/web-search.ts:65`）。同时提供「搜索 API + 抓取 API」的厂商最容易直接复用该抽象：
   - **Kimi/Moonshot**：`POST /v1/tools/search(_pro)` + `POST /v1/tools/fetch`，字段与计费模型和 DeepSeek 高度相似，**A 类首选**。
   - **GLM 智谱**：`POST /paas/v4/web_search` + `POST /paas/v4/reader`，同样成对，**A 类首选**。
   - **Microsoft Web IQ**（非 Copilot 消费端）：`POST /v3/search/web` + `POST /v3/browse`，但需独立 Azure/Web IQ 凭据与条款约束，**A 类次选**。
2. **只有搜索、没有官方 REST 抓取 API** 的主动 API：**StepFun**（`POST /v1/search`，仅 MCP 有 `web_fetch`）、**Perplexity**（`POST /search`，无 fetch）。它们要实现 `WebSearchBackend.fetch` 需引入通用抓取兜底或扩展接口能力声明，不能像 DeepSeek 那样「一个适配器两端齐全」。
3. **Server-side tool（模型请求内声明）** 需要扩展 nexora 的 `ModelProvider` 请求/响应层（声明 hosted tool、解析 `web_search_call` / `server_tool_use` / `citations` / `annotations`、处理 `pause_turn` 等）。按现有 `provider kind` 复用难度排序：
   - 可直接复用 `openai-responses`：**OpenAI `web_search`**、**xAI `web_search`**、**Kimi Responses `web_search`**、**MiniMax `/v1/responses` `web_search`**、**Qwen Responses `web_search`**、**DeepSeek `deepseek_web_search`**（但 DeepSeek 不推荐走 server-side）。
   - 可直接复用 `anthropic-messages`：**Anthropic `web_search_20250305` + `web_fetch_20250910`**、**MiniMax `/anthropic/v1/messages` `web_search_20250305`**、**Qwen Anthropic `web_search_20250305`**（需 workspace 域名/计费头）。
   - 现有 3 种 kind 都覆盖不了：**Google Gemini**（Interactions API `google_search` / `url_context`，OpenAI 兼容端点明确不支持 Google 搜索；需新增 provider kind）、**Mistral**（内置 `web_search` 只在 Agents/Conversations API，明确不支持 Chat Completions）。
4. **与 ADR-0058 旧清单相比的变化**：
   - **Mistral 已不再是「无搜索」**：Agents API / Conversations API 内置 `web_search`、`web_search_premium`，但不支持 Chat Completions，现有 provider kind 无法直接复用。
   - **Kimi/Moonshot 原清单漏列**，实际同时有主动 API 与 Responses `web_search`，且是 A 类最适配者。
   - **DeepSeek 价格变化**：官方中文文档现为每 1,000 次成功请求 **5 元**（旧 ADR 写 `$0.75/1000`；美元价以海外页/账单为准，待核实）；同时 DeepSeek 新增了免费（仅计 token）的 server-side `deepseek_web_search` / `deepseek_read_url`。
   - **OpenAI**：新集成应使用 Responses `{"type": "web_search"}`，`web_search_preview` 为 legacy。
   - **Anthropic**：`web_search` 已有 `web_search_20250305` / `20260209` / `20260318` 三个版本，另有 `web_fetch` 工具。
   - **Google Gemini**：文档已切到 Interactions API，`tools: [{"type":"google_search"}]` + `url_context`；Gemini 3+ 为 5,000 次/月免费（全 Gemini 3+ 模型共享）后 $14/1,000 次搜索查询，旧 2.5 模型为 $35/1,000 grounded prompts。
   - **xAI**：Responses API 使用 `{"type":"web_search"}`，$5/1,000 calls；旧 Live Search `search_parameters` 仍在 Chat Completions 文档出现（$25/1,000 sources），不要混用。
   - **Microsoft**：Bing Search API v7 已于 2025-08-11 退役；现为 **Web IQ**（独立主动 API，$7/1,000 search + $1/1,000 browse）与 **Grounding with Bing Search**（Foundry Agent 工具，$14/1,000 transactions，结果不直接给应用）。
   - **GLM**：国内站搜索引擎 `search_std` ¥0.01/次、`search_pro` ¥0.03/次、`search_pro_sogou`/`search_pro_quark` ¥0.05/次；国际站 Z.AI 内置 Web Search $0.01/use。另有 Web Reader API。
   - **MiniMax**：Server Tools 仍为 Beta，`web_search` ¥0.03/次。
   - **StepFun**：`POST /v1/search`，官方 API 定价「互联网搜索 0.04 元/次」。
   - **Qwen**：Chat Completions `enable_search`、Responses/Anthropic `web_search` 均为 server-side；`web_extractor` / Anthropic `web_fetch` 需与 `web_search` 同时开启且需思考模式/计费头，较脆弱。
   - **Cohere**：v2 无内置 web search；v1 `connector`（含 `web-search`）已于 2025-09-15 弃用，归兜底。

---

> 实现状态（2026-12-23）：多厂商基础层（`webSearch.mode = "active"` 路由 + `WebSearchBackend.capabilities.fetch` + 公共 HTTP helper/registry）与 Kimi、GLM、StepFun 主动 API 适配器已落地；MiniMax 已通过通用 `openai-responses` hosted 路径接入（Beta 限制见 ADR-0058）；WSA、Qwen 等仍按下方顺序待实现，详见 ADR-0058 验证章节。

## 1. 调研口径与 nexora 抽象约束

### 1.1 现有抽象（不写代码，仅对齐约束）

- 端口：`packages/nexora/src/ports/web-search.ts:65`
  - `available: boolean`
  - `search(query, { count }, signal): Promise<{ results: WebSearchResult[] }>`
  - `fetch(url, signal): Promise<{ title, content }>`（`content` 为 Markdown）
  - `WebSearchResult`：`title`、`url`、`snippet`、可选 `summary`、`siteName`、`date`、`authority`
- 现有实现：`DeepSeekWebSearchBackend`（`packages/nexora/src/adapters/web/deepseek-web-search.ts:41`），调用 `POST https://api.deepseek.com/v1/tools/search` 与 `/v1/tools/fetch`，复用 `DEEPSEEK_API_KEY`。
- 现有路由：`packages/nexora/src/cli/provider-runtime.ts:254-270` 写死 `effective.model?.provider === "deepseek"`，其余 provider 报 `web_search_unavailable_for_provider`；`resolveWebSearch` 尚未形成独立路由表。
- 现有 provider kind（`packages/nexora/src/application/model/provider-registry.ts:11`）：`openai-responses`、`openai-chat`、`anthropic-messages`。凭据环境变量默认 `<PROVIDER>_API_KEY`，可由 `providers.<name>.credential.env` 覆盖（同文件 `:133`）。

### 1.2 形态分类

- **主动 API**：厂商提供独立 HTTP 端点，返回结构化搜索结果/正文，模型无关；可直接实现 `WebSearchBackend`。
- **Server-side tool / grounding**：在模型请求的 `tools` 中声明（或通过请求参数开关），厂商服务端执行搜索/注入上下文，结果以 citations / tool result 块返回；需要扩展 `ModelProvider` 请求层，且**换模型/换端点即失效**。
- **无**：归入通用兜底（Tavily / Brave / SearXNG + 通用 HTTP 抓取）。

### 1.3 接入难度分级

- **A（主动 API，改动小）**：实现一个新的 `WebSearchBackend` 适配器 + 在路由表登记；不改模型协议/请求层。
- **B（server-side tool，需扩请求层）**：扩展 `ModelProvider` 请求构造与响应/流式解析，处理厂商特有的 server tool 块、citation、续跑语义。
- **兜底（当前不做）**：仅列入总表。

---

## 2. 厂商逐家调研

### 2.1 OpenAI

1. **形态**：Server-side tool（Responses API hosted tool）。
2. **接入面**：
   - Endpoint：`POST https://api.openai.com/v1/responses`。
   - 工具声明：`tools: [{"type": "web_search"}]`（新集成推荐）；`web_search_preview` 仍接受但为 legacy，不支持 `filters`、`external_web_access`、`return_token_budget`。
   - 请求关键字段：`search_context_size`（`low`/`medium`/`high`）、`external_web_access`（`false` 为仅缓存/离线）、`filters.allowed_domains` / `filters.blocked_domains`（各最多 100、不带 scheme、自动含子域）、`return_token_budget`（仅 `default`/`unlimited`，仅 GPT-5+ reasoning + hosted `web_search`）、`user_location`（`approximate` + country/city/region/timezone）、顶层 `max_tool_calls`、`include: ["web_search_call.action.sources", "web_search_call.results"]`；图片搜索 `search_content_types` / `image_settings`。
   - 响应：`output` 含 `web_search_call`（`action.type` 为 `search` / `open_page` / `find_in_page`，后两者仅 reasoning 模型支持）；文本在 `message.content[0].text`，引用在 `annotations`（`url_citation`，含 url/title/start_index/end_index）；`sources` 为完整参考 URL 列表（数量通常多于 inline citation）。`open_page` / `find_in_page` 表明 reasoning 模型可在服务端打开/页内检索，但**无独立 fetch API**。
   - Chat Completions：仅专用搜索模型（如 `gpt-5-search-api`；`gpt-4o-search-preview`/`gpt-4o-mini-search-preview` 已废弃，2026-07-23 关停）。
3. **鉴权与凭据**：复用模型 key，`Authorization: Bearer $OPENAI_API_KEY`；环境变量 `OPENAI_API_KEY`。
4. **计费/额度**：`web_search` 每次搜索 $10/1,000 calls（官方定价页「网络搜索」$10.00/1,000 次调用，搜索内容 token 免费；旧预览/非 reasoning 档曾为 $25/1,000，以官方定价页为准）；无公开免费额度。限流随底层模型 tier。
5. **与 nexora 抽象的可用性**：
   - 不能直接 `implements WebSearchBackend`（没有独立 search/fetch HTTP API）。
   - 现有 `openai-responses` kind 可复用同一端点/凭据，但需扩 `ModelProvider`：请求层注入 hosted tool，响应层解析 `web_search_call`/annotations/sources。
   - 路由：`openai` provider → OpenAI server-side；需要路由表不再是 `deepseek` 硬编码。
6. **风险与限制**：URL 过滤最多 100 域名且不带协议前缀；`web_search_preview` 功能受限；部分新字段尚未进入官方 SDK 类型（文档示例有 `@ts-expect-error`）；无独立 fetch 工具暴露给应用；长研究任务需 background / 流式，成本随模型自主调用次数增长，需要 `max_tool_calls` 与 per-turn 预算。Beta/GA：文档未显式标注，但 `web_search` 已是推荐稳定路径、`web_search_preview` 为 legacy。
7. **官方链接**：
   - https://developers.openai.com/api/docs/guides/tools-web-search/
   - https://openai.com/api/pricing/
   - https://developers.openai.com/api/docs/models/gpt-4o-search-preview

---

### 2.2 Anthropic

1. **形态**：Server-side tool（Messages API server tool）。
2. **接入面**：
   - Endpoint：`POST https://api.anthropic.com/v1/messages`。
   - `web_search` 工具版本：`web_search_20250305`（基础）、`web_search_20260209`（动态过滤 dynamic filtering）、`web_search_20260318`（增加 `response_inclusion`）。声明示例：`{"type":"web_search_20250305","name":"web_search","max_uses":5,"allowed_domains":[...],"blocked_domains":[...],"user_location":{...}}`。
   - `web_fetch` 工具版本：`web_fetch_20250910`（基础）、`20260209`、`20260309`（`use_cache`）、`20260318`（`response_inclusion`）；参数含 `max_uses`、`allowed_domains`/`blocked_domains`、`max_content_tokens`、`citations`（默认关闭）、`url_sources`。
   - 响应：`content` 中 `server_tool_use`（`name:"web_search"`，`input.query`）→ `web_search_tool_result`（`content: [{type:"web_search_result", url, title, page_age, encrypted_content}]`）→ `text` 块带 `citations`（`web_search_result_location`：`url`、`title`、`encrypted_index`、`cited_text`）。多轮需原样回传 `encrypted_content`/`encrypted_index`。`stop_reason` 可能为 `pause_turn`，需原样回传 assistant 内容续跑。`usage.server_tool_use.web_search_requests` 计数。
   - `web_fetch` 响应为 `web_fetch_tool_result` → `web_fetch_result`（`url`、`content` document、`retrieved_at`）。
3. **鉴权与凭据**：复用模型 key（`x-api-key` / `ANTHROPIC_API_KEY`）；环境变量 `ANTHROPIC_API_KEY`。
4. **计费/额度**：web search **$10/1,000 次搜索** + 搜索内容标准 token 费；失败的搜索不计费，每次搜索计 1 次（与返回条数无关）。`web_fetch` **无额外费用**，仅计抓取内容进入上下文的 token 费。无公开免费额度。
5. **与 nexora 抽象的可用性**：
   - 不能直接 `implements WebSearchBackend`（server tool 结果依赖模型上下文与加密块回传）。
   - 现有 `anthropic-messages` kind 可复用，但需扩请求层（声明 server tools）与响应/流式层（解析 server_tool_use/web_search_tool_result/citations/pause_turn、保留加密块）。
   - 路由：`anthropic` provider → Anthropic server-side；`fetch` 能力可由 `web_fetch` server tool 提供，或保留 nexora 的 `web_fetch` 工具走通用抓取。
6. **风险与限制**：`allowed_domains` 与 `blocked_domains` 互斥（同时传 400）；域名不带 scheme，可带路径；`user_location` 需 `type:"approximate"`；动态过滤版本默认 `allowed_callers:["code_execution_20260120"]`，不支持 programmatic tool calling 的模型需显式 `["direct"]`；ZDR 受 `allowed_callers` 影响，web_fetch 文档明确 HIPAA 不适用；web_fetch 只允许抓取此前出现在对话上下文中的 URL（系统提示中的 URL 不算），不支持 JS 渲染页，URL 最长 250 字符；搜索结果块含加密内容，不能丢失/修改；Search 内容是否返回正文：`web_search_result` 为服务端加密内容，面向应用可见字段有限（url/title/page_age/encrypted_content），正文主要由 `web_fetch` 提供。Beta/GA：文档未标 beta 头，但不同版本/平台能力有差异。
7. **官方链接**：
   - https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool
   - https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool
   - https://platform.claude.com/docs/en/agents-and-tools/tool-use/server-tools

---

### 2.3 Google Gemini

1. **形态**：Grounding / server-side tool（Interactions API；旧 Generate Content API 为 `google_search_retrieval` → 现 `google_search`）。
2. **接入面**：
   - Interactions API：`POST` Interactions endpoint（SDK `client.interactions.create`），`tools: [{"type":"google_search"}]`；抓取正文用 `tools: [{"type":"url_context"}]`（可与 `google_search` 组合）。
   - 响应：`steps` 含 `google_search_call`（`arguments.queries`）、`google_search_result`（`result[].search_suggestions` HTML 片段）、`model_output` 文本块带 `annotations`（`url_citation`：url/title/start_index/end_index）；`url_context_result` 步骤返回每个 URL 抓取状态/retrieved URL（调试用）。旧 `groundingMetadata` 字段仅出现在 Generate Content 兼容路径说明中，Interactions 文档以 steps/annotations 为主。
   - 请求参数：Interactions 文档示例仅展示 `tools`；`google_search_call` 中查询数为模型自主生成，多轮推理可能发起多次查询。
3. **鉴权与凭据**：复用模型 key（`x-goog-api-key: $GEMINI_API_KEY` 或 SDK 读取 `GEMINI_API_KEY`/`GOOGLE_API_KEY`，两者优先级待核实）；环境变量 `GEMINI_API_KEY`。
4. **计费/额度**：
   - Gemini 3 及更新模型：**每月 5,000 次免费搜索请求**（所有 Gemini 3+ 模型共享），超出 **$14/1,000 次搜索查询**（按模型实际执行的每个唯一非空查询计费，即使 `google_search_call` 未列出）；Paid Tier 默认 **1,500 RPD**/项目上限；Grounding 输入 token 不收费。
   - Gemini 2.5 及更早：按 grounded prompt 计费，$35/1,000 grounded prompts（免费档 1,500 RPD 等，视模型档位）。
   - URL context：免费，抓取内容按模型输入 token 计费。
5. **与 nexora 抽象的可用性**：
   - 不能直接 `implements WebSearchBackend`（无独立搜索 REST API 给任意模型用）。
   - **现有 3 种 provider kind 都不适配**：Gemini OpenAI 兼容端点不支持 `google_search` / 托管工具（论坛与 Google Cloud 文档明确托管式 Google 网页搜索不可用）；需新增 provider kind（如 `google-gemini` / Interactions API 适配器）。
   - 路由：`gemini` provider → server-side；抓取可走 `url_context`。
6. **风险与限制**：Gemini 3+ 按实际查询计费且可能高于返回的 `google_search_call` 数，账单对账以 Cloud Billing 为准；`search_suggestions` 是 HTML 片段，需按 ToS 展示；URL context 支持最多 20 URLs/请求、单 URL ≤34MB、仅公开可访问 URL（localhost/私网/ngrok 不支持），支持 text/html/json/pdf/图片，不支持付费墙、YouTube、Google Workspace 文件、音视频；`google_search_result` 的 search suggestions 需遵守展示条款；模型/工具组合受模型版本限制。GA/Beta：`google_search`、`url_context` 为 GA 工具（文档未标 beta）。
7. **官方链接**：
   - https://ai.google.dev/gemini-api/docs/google-search
   - https://aistudio.google.com/docs/url-context
   - https://ai.google.dev/gemini-api/docs/pricing
   - https://cloud.google.com/vertex-ai/generative-ai/pricing

---

### 2.4 DeepSeek（已有，作对照）

1. **形态**：**两种都有**。
   - 主动 API：独立 `POST /v1/tools/search` + `POST /v1/tools/fetch`（已由 `DeepSeekWebSearchBackend` 接入）。
   - Server-side tool：`deepseek_web_search`（联网/深度思考搜索/图片搜索）与 `deepseek_read_url`（阅读用户消息中的链接），在 Messages（`/anthropic/v1/messages`）、Responses、Chat Completions 中声明；**type 不是 `web_search`**。
2. **接入面**：
   - 主动 API：Base `https://api.deepseek.com`。
     - Search 请求：`query`（1~10000 字符，支持 `site:`/`-site:`/`lang:`/`after:`/`before:`/精确短语等操作符）、`count`（1~50，默认 10）、`ori_question`、`localization`（本地化 IP）、`need_content`（true 时 `content` 返回网页正文）。
     - Search 响应：`results[]`：`rerank_score`(0~3)、`title`、`url`、`snippet`、`summary`、`content`、`site_name`、`site_icon`、`date`（RFC3339 UTC）、`authority`(0~4，-1 未知)。
     - Fetch 请求：`url`（≤8192，含 host 的 HTTP/HTTPS，不能带用户名/密码）；响应：`title`、`content`（Markdown 正文）。
     - 错误为 OpenAI 兼容格式；400/401/402/403/404/408/413/429/500/504。
   - Server-side：Tools `[{"type":"deepseek_web_search","name":"deepseek_web_search"},{"type":"deepseek_read_url","name":"deepseek_read_url"}]`；`tool_choice` 不能指定这两个工具；不支持 `allowed_domains`/`blocked_domains`/`user_location`；不能与其他服务端工具（除 `safety_check`/`title`）混用；深度思考搜索最多约 20 次工具调用；`web_search_tool_result` 中 `snippet`/`site_name`/`site_icon` 为扩展字段，`read_link` 正文加密在 `signature` 中，应用不可直接拿到正文。
3. **鉴权与凭据**：复用同一 `DEEPSEEK_API_KEY`（Bearer / Anthropic `x-api-key`）；现有实现复用 `providers.deepseek.credential.env`。
4. **计费/额度**：
   - 主动 API：Search 与 Fetch 各 **5 元 / 1,000 次成功请求**（官方中文文档，仅 HTTP 200 且有结果计费；失败/空结果/超时不收费；count 不影响单价）。旧 ADR 记录 `$0.75/1000`，美元页/海外价待核实。
   - Server-side 工具：**搜索/抓取/图片搜索均不计费**，只计模型 token。
   - 限速：Search 100 QPS、Fetch 25 QPS（账号级，Fetch 另有目标域名 QPS）；超限 429。
5. **与 nexora 抽象的可用性**：
   - 主动 API **已实现 `WebSearchBackend`**；现有适配器可小幅增强：解析 `content`/`rerank_score`/`site_icon`/`date`、支持 `need_content` / `ori_question` / `localization`（当前只发 `query`/`count`/`need_content:false`）。
   - 路由当前硬编码 `deepseek`（`provider-runtime.ts:254-270`），新增其他厂商时应改为可配置路由表，但保留 DeepSeek 为默认实现。
   - Server-side 形态不适合作为通用 web_search 工具：`tool_choice` 无法强制、无域名/地域过滤、不可与其他 server tools 混用，且正文不可见；建议继续以主动 API 为主。
6. **风险与限制**：Search 暂不支持图片搜索（图片搜索仅 server-side `deepseek_web_search`）；Fetch 受目标站可用性/策略影响；主动 API 的 `content` 是否包含完整 Markdown 需 `need_content:true`（会增大响应与 token 成本）；server-side 返回内容加密且不可续写带工具回复；429 需客户端退避重试。
7. **官方链接**：
   - https://api-docs.deepseek.com/zh-cn/guides/search
   - https://api-docs.deepseek.com/zh-cn/guides/web_tools/

---

### 2.5 GLM 智谱（Z.AI / BigModel）

1. **形态**：**两种都有**。
   - 主动 API：独立 Web Search API + Web Reader API。
   - Server-side/对话内：Chat Completions `tools` 中声明 `{"type":"web_search","web_search":{...}}`（国内站文档；国际站 Chat Completions 文档示例为 `search_pro_jina`，兼容性待核实）。
2. **接入面**：
   - 国内站 Base `https://open.bigmodel.cn/api/paas/v4`；国际站 Base `https://api.z.ai/api/paas/v4`。
   - 独立 Web Search：`POST /paas/v4/web_search`。请求：`search_query`（建议 ≤70 字符，必填）、`search_engine`（必填：`search_std` / `search_pro` / `search_pro_sogou` / `search_pro_quark`；国际站示例 `search-prime`）、`search_intent`（bool，默认 false）、`count`（1~50，默认 10）、`search_domain_filter`（白名单域名）、`search_recency_filter`（`oneDay`/`oneWeek`/`oneMonth`/`oneYear`/`noLimit`）、`content_size`（`medium`/`high`）、`request_id`、`user_id`。响应：`id`、`created`、`request_id`、`search_intent[]`、`search_result[]`：`title`、`content`（摘要）、`link`、`media`（站点名）、`icon`、`refer`、`publish_date`。
   - 独立 Web Reader：`POST /paas/v4/reader`。请求：`url`（必填）、`timeout`（默认 20s）、`no_cache`、`return_format`（默认 `markdown`，可选 `text`）、`retain_images`、`no_gfm`、`keep_img_data_url`、`with_images_summary`、`with_links_summary`。响应：`reader_result`：`title`、`content`（解析后的正文，Markdown/文本）、`description`、`url`、`metadata`、`external`。
   - Chat 内置工具：`tools: [{"type":"web_search","web_search":{"enable":"True","search_engine":"search_pro","search_result":"True","search_prompt":"...{{search_result}}...","count":"5","search_domain_filter":"...","search_recency_filter":"noLimit","content_size":"high"}}]`；响应 `message.content` 含 `[来源:ref_n]`，顶层 `web_search` 数组回报来源记录（需 `search_result` 开启；注意示例中数值/布尔以字符串传入）。
3. **鉴权与凭据**：复用平台 API Key（Bearer）；国内常用 `ZHIPUAI_API_KEY`，国际站 Z.AI 用 `ZAI_API_KEY`；nexora 默认按 provider 名生成 `<PROVIDER>_API_KEY`（如 `glm` → `GLM_API_KEY`），可用 `providers.glm.credential.env` 指定。
4. **计费/额度**：
   - 国内站：`search_std` ¥0.01/次、`search_pro` ¥0.03/次、`search_pro_sogou` ¥0.05/次、`search_pro_quark` ¥0.05/次；Web Reader 单价公开定价页未列（**待核实**，不可当免费）。
   - 国际站 Z.AI：内置 Web Search $0.01/use（定价页）。
   - 无公开通用免费额度（部分模型如 GLM-4.7-Flash/4.5-Flash 模型本身免费，但搜索工具按次计费）。
5. **与 nexora 抽象的可用性**：
   - **可直接 `implements WebSearchBackend`**：search → `POST /paas/v4/web_search`（`link`→url、`content`→snippet/summary、`media`→siteName、`publish_date`→date；`content_size:"high"` 提升摘要长度）；fetch → `POST /paas/v4/reader`（`return_format:"markdown"`，`reader_result.content`/`title`）。
   - 现有 provider kind：国内/国际站均走 OpenAI 兼容（现有 `openai-chat` 可承载模型调用），但搜索后端是独立 API，复用同一 provider 凭据即可，**无需新 kind**。
   - 路由：`glm` / `zhipu` provider → GLM 后端；`resolveWebSearch` 需从硬编码改为查表。
6. **风险与限制**：独立 Search 的 `search_query` 建议 ≤70 字符，长查询会失去语义；不同搜索引擎支持字段略有差异（`search_domain_filter`/`count` 对部分引擎有特殊限制，同时传 domain + recency 时 count 不生效）；Search 返回的是摘要 `content`，不是完整 Markdown 正文，需 Reader 二次抓取；Reader 单价未公开（待核实）；国内站与国际站搜索引擎编码/计价不同，不能混用；Chat 工具字段示例以字符串传值，SDK/协议一致性一般；`content_size` 仅 medium/high，不保证固定字数。GA/Beta：独立搜索/Reader 为正式 API；Chat 内置工具未标 beta。
7. **官方链接**：
   - https://docs.bigmodel.cn/cn/guide/tools/web-search
   - https://docs.bigmodel.cn/api-reference/工具-api/网络搜索（实际 URL：https://docs.bigmodel.cn/api-reference/%E5%B7%A5%E5%85%B7-api/%E7%BD%91%E7%BB%9C%E6%90%9C%E7%B4%A2 ）
   - https://docs.bigmodel.cn/cn/guide/start/pricing
   - https://docs.z.ai/api-reference/tools/web-search
   - https://docs.z.ai/api-reference/tools/web-reader
   - https://docs.z.ai/guides/overview/pricing

---

### 2.6 MiniMax

1. **形态**：Server-side tool（Beta，Server Tools）。
2. **接入面**：
   - 支持接口：Anthropic Messages API `POST https://api.minimax.cn/anthropic/v1/messages`、OpenAI Responses API `POST https://api.minimax.cn/v1/responses`（国际站基址 `api.minimax.io` 待核实）。
   - 工具声明：Anthropic `{"type":"web_search_20250305","name":"web_search"}`；Responses `{"type":"web_search"}`。
   - 响应：Anthropic `message.content` 含 `thinking`、`text`、`server_tool_use`（`name:"web_search"`, `input.query`）、`web_search_tool_result`（`content` 为 `web_search_result[]`，含 `title`、`url`、`page_age`、`content`）；Responses `output[]` 含 `reasoning`、`message`（`annotations` 可带 `url_citation`）、`web_search_call`（`action.query`），顶层 `output_text`。达到搜索次数上限时 `stop_reason:"pause_turn"`，需回传 content 续跑。
3. **鉴权与凭据**：复用 `MINIMAX_API_KEY`；Anthropic 用 `x-api-key` + `anthropic-version: 2023-06-01`，Responses 用 `Authorization: Bearer`。
4. **计费/额度**：服务端工具 `web_search` 官方定价 **0.03 元/次**；模型 token 另计；无公开免费额度说明（待核实是否有活动额度）。
5. **与 nexora 抽象的可用性**：
   - 不能直接 `implements WebSearchBackend`（无公开独立搜索 REST API；文档只给 server-side）。
   - 现有 `anthropic-messages` / `openai-responses` kind **可复用协议与 baseUrl**，但需扩请求层声明 server tool、解析 tool result 与 `pause_turn`。
   - 另存在 MCP 形态 `web_search`（M Plan / Coding Plan，`platform.minimax.io/docs/m-plan/mcp-guide`），可作为兜底/工具接入，但不是 `WebSearchBackend` 的 REST 后端。
6. **风险与限制**：**Beta**，功能与参数可能随时调整；目前只有 `web_search`，无 `web_fetch`/域名过滤/地域/`max_uses` 文档参数；搜索完全在服务端完成，单请求耗时更长，需调大客户端超时；响应中 `web_search_result.content` 含页面内容片段（非完整页）；`pause_turn` 需应用层续跑；国内外 host 与计价（美元页）待核实。
7. **官方链接**：
   - https://platform.minimax.cn/docs/guides/server-tools
   - https://platform.minimax.cn/docs/pricing/overview
   - https://platform.minimax.io/docs/m-plan/mcp-guide

---

### 2.7 StepFun 阶跃星辰

1. **形态**：主动 API（搜索）；抓取仅见于 StepSearch MCP 的 `web_fetch`，REST 未见独立 fetch 端点（待核实）。
2. **接入面**：
   - Endpoint：`POST https://api.stepfun.com/v1/search`。
   - 请求：`query`（必填）、`n`（1~20，默认 10）、`category`（可选：`programming`/`research`/`gov`/`business`，不传为全部；非法值 400）。
   - 响应：`query`、`category`、`results[]`：`url`、`position`、`title`、`time`（索引时间）、`snippet`、`content`（完整内容）。
   - 另有 StepSearch MCP（`https://api.stepfun.com/step_plan/v1/mcp/web_search/mcp`，Streamable HTTP）提供 `web_search` + `web_fetch`；`web_fetch` 不单独计费。
3. **鉴权与凭据**：复用平台 API Key（Bearer）；文档同时出现 `STEP_API_KEY` 与 `STEPFUN_API_KEY`（待核实统一命名）；Step Plan MCP 可能使用独立套餐 Key（待核实）。
4. **计费/额度**：API 定价「互联网搜索 **0.04 元/次**」；StepSearch MCP `web_search` 0.04 元/次、`web_fetch` 不单独计费，消耗 Step Plan 月度 Credit（月末清零）；无公开免费额度说明。
5. **与 nexora 抽象的可用性**：
   - `search()` 可直接实现（结果映射：`url`、`title`、`snippet`、`summary`/content 可选、`date`←`time`、`position`→顺序）。
   - `fetch()` **缺少官方 REST 支持**：需扩展 `WebSearchBackend` 能力声明（允许无 fetch）或退回通用 HTTP 抓取 / 引入 MCP；在接口仍是强约束 `fetch()` 前，不能像 DeepSeek 一样完整实现。
   - 现有 `openai-chat` 可作为模型 provider；搜索后端用同一 `STEP_API_KEY`，无需新 kind。
6. **风险与限制**：`content` 字段文档称「完整内容」，但未明确是否为 Markdown；无官方 REST 正文抓取；`category` 取值严格（错误即 400）；`n` 最大 20；内容安全审核可能返回 451（第三方实现记录，官方文档未见，待核实）；价格/RPM 随账号分档与 Step Plan 额度变化；`time` 是索引时间不一定是发布时间。GA/Beta：网页搜索 API 未标 beta。
7. **官方链接**：
   - https://platform.stepfun.com/docs/zh/api-reference/Search/search
   - https://platform.stepfun.com/docs/zh/guide/web_search
   - https://platform.stepfun.com/docs/zh/guides/developer/search-mcp
   - https://platform.stepfun.com/docs/zh/guides/pricing/details

---

### 2.8 Qwen 通义千问（阿里云百炼 / DashScope）

1. **形态**：Server-side tool / grounding（模型请求内开关/工具）；同账号也有百炼「联网搜索 MCP」与阿里云 AI 搜索开放平台独立联网搜索 API（另一产品/计费，待核实是否同 key）。
2. **接入面**（阿里云百炼）：
   - Base：DashScope / OpenAI 兼容 Chat Completions `compatible-mode/v1/chat/completions`；Responses；Anthropic 兼容 `https://{WorkspaceId}.{region}.maas.aliyuncs.com/apps/anthropic`（注意 workspace 子域，不是通用 base URL）。
   - **Chat Completions**：`enable_search: true` + `search_options: {search_strategy: "turbo"|"max"|"agent"|"agent_max", forced_search, enable_source, enable_citation, citation_format: "[1]"|"[ref_1]", freshness: 7|30|180|365, assigned_site_list, enable_search_extension, prepend_search_result, intention_options.prompt_intervene}`；`include_tool_usage: true` 看 `usage.x_tools.search.count`。响应 `output.search_info.search_results[]`（`url`、`title`、`index`、`icon`、`site_name`），正文带 `[ref_n]` 角标；DashScope 原生还有 `search_info`、`usage.plugins.search`。
   - **Responses**：`tools: [{"type":"web_search"}]`；来源通过 `web_search_call.action.sources` 返回；计次 `usage.x_tools.web_search.count` 或 `tool_usage.web_search.num_requests`。
   - **Anthropic 兼容**：`tools: [{"type":"web_search_20250305","name":"web_search","max_uses":3}]`；返回 `server_tool_use`、`web_search_tool_result`、`text`、`usage.server_tool_use.web_search_requests`。
   - **网页抓取**：Responses 需同时加 `{"type":"web_search"}` + `{"type":"web_extractor"}`（+ 可选 `code_interpreter`），且需开启思考模式 `enable_thinking: true`；Anthropic 侧加 `name:"web_fetch"` 且必须同时加 `name:"web_search"`，并要求 system 传 `x-anthropic-billing-header: cc_entrypoint=cli;`；`agent_max` 下网页抓取限时免费。
   - 支持的模型：Qwen4/Qwen3.8 等 Qwen 系列，以及百炼上部署的 DeepSeek V4/V4.1、GLM-5.2/5.3、Kimi K3/K3.1-Pro 等第三方模型（具体以支持表为准）。
3. **鉴权与凭据**：`DASHSCOPE_API_KEY`（Bearer / `x-api-key`）+ `DASHSCOPE_WORKSPACE`（workspace 子域与部分客户端）；环境变量 `DASHSCOPE_API_KEY`、`DASHSCOPE_WORKSPACE`。
4. **计费/额度**：
   - 联网搜索 `enable_search`：`turbo` 3 元/千次、`max` 4 元/千次（仅华北2 北京）；`agent`/`agent_max` 4 元/千次（北京及全球多地域）；Responses/Anthropic `web_search` 4 元/千次（北京及全球多地域）；新加坡国际部署 73.392381 元/千次。
   - 同一阿里云主账号前 **2,000 次**联网搜索调用免费（仅一次，不按月刷新；适用 `enable_search` turbo/max 与联网搜索 MCP；文档另一处说明不含独立联网搜索 API）。
   - 检索到的网页内容计入模型输入 token，另按模型价计费；网页抓取单独计算联网搜索费用（`agent_max` 限时免费）。
   - 限流：15 RPS（主账号维度，不区分模型/Key），超限**不报错但跳过搜索**。
5. **与 nexora 抽象的可用性**：
   - 不能直接 `implements WebSearchBackend`：所有内置方式都返回「模型答案 + 来源/引用」，不是纯搜索结果列表（虽然 `search_info.search_results` 可解析出结果，但本质仍消耗模型调用且受模型支持表约束）。
   - **Chat Completions `enable_search`** 理论上可在现有 `openai-chat` provider 上加一个厂商扩展字段，但需改请求层（非标准 OpenAI 字段）与响应解析；Responses/Anthropic 形态需扩对应请求层。
   - 现有 `openai-chat` 可复用 DashScope 兼容端点；Anthropic 端点需要 workspace 子域，现有 `anthropic-messages` 只要 baseUrl 可配即可用，但工具解析需扩展。
   - 路由：`qwen`/`dashscope` provider → Qwen server-side；若要做模型无关主动搜索，需另评估阿里云 AI 搜索开放平台/百炼 MCP（独立 key/计费）。
6. **风险与限制**：英文提问触发搜索较不稳定（官方建议中文或 `forced_search:true`）；模型可能自主不搜索；15 RPS 超限静默跳过搜索（不是错误）；支持模型/协议矩阵复杂，部分模型仅支持特定协议；Anthropic 兼容端点需要 workspace 子域，`web_extractor` 还需思考模式与 Claude Code 计费头，易受客户端标识影响；内容安全拦截可能返回 400 `DataInspectionFailed`；Responses/Anthropic 下 `web_search` 不支持 `search_options` 参数；`count` 类字段在意图判定阶段即置位，不等于已完成检索，对账以账单为准。GA/Beta：联网搜索整体 GA，部分策略/模型组合可能为预览（待核实）。
7. **官方链接**：
   - https://docs.bailian.console.aliyun.com/zh/model-studio/web-search
   - https://docs.bailian.console.aliyun.com/zh/model-studio/web-extractor
   - https://platform.qianwenai.com/docs/developer-guides/getting-started/pricing
   - https://help.aliyun.com/zh/open-search/search-platform/product-overview/billing-methods-and-billing-items

---

### 2.9 Perplexity

1. **形态**：独立主动搜索 API（Search API）；另有 Agent API / Sonar（答案引擎，不属于 `WebSearchBackend`）。
2. **接入面**：
   - Endpoint：`POST https://api.perplexity.ai/search`。
   - 请求：`query`（string 或 1~5 个 query 数组，单条 1~8192 bytes）、`max_results`（web/fast 1~20，people 1~50，默认 10）、`max_tokens_per_page`（1~1,000,000，控制每条 `snippet` 的页面文本 token，不影响价格）、`search_type`（`web` 默认 / `fast` / `people`）、`country`、`search_language_filter`（最多 20 个 ISO 639-1）、`search_domain_filter`（最多 200 条，`-` 前缀排除）、`search_recency_filter`（hour/day/week/month/year）、`search_after_date_filter`/`search_before_date_filter`（MM/DD/YYYY）、`last_updated_after_filter`/`last_updated_before_filter`、`snapshot_as_of`（RFC3339，不能与 recency/日期过滤/people 同用）、`display_server_time`。
   - 响应：`id`、`results[]`：`title`、`url`、`snippet`（页面抽取文本，可较长）、可选 `date`、`last_updated`；`server_time`（可选）。不返回模型生成答案。
3. **鉴权与凭据**：独立 key，`Authorization: Bearer $PERPLEXITY_API_KEY`；环境变量 `PERPLEXITY_API_KEY`。
4. **计费/额度**：Search API 标准 `web` **$5/1,000 成功请求**；`fast` **$1/1,000 成功请求**；一个请求最多 5 个 query 仍按 1 次计费；成功但无结果也计费，无效/限流/上游失败不计费；无额外 token 费（若把结果再喂模型，模型费另计）。Agent API 工具另计：`web_search` 标准 $0.0025/次、fast $0.001/次，`fetch_url` $0.0005/次。免费额度未在官方定价页确认（**待核实**）。
5. **与 nexora 抽象的可用性**：
   - `search()` 可直接实现（results 字段齐全；`snippet` 可按 `max_tokens_per_page` 控制，可截断到 `snippet`/`summary`）。
   - `fetch()` 无官方独立抓取端点（Agent API 的 `fetch_url` 是 agent 工具，不等价独立 API）；需通用抓取兜底或能力声明降级。
   - Perplexity 不作为 nexora 模型 provider（不接入模型推理），但可作为**模型无关的搜索后端**（类似兜底候选）或独立 provider 路由项。
6. **风险与限制**：`snippet` 是抽取文本而非完整页面；`date` 可能缺失；多 query 合并结果；`snapshot_as_of` 最长 365 天且与其他日期过滤互斥；搜索类型 `people` 有独立限额 50；返回 `snippet` 可能较长（默认 `max_tokens_per_page` 未在页面明示，待核实）；无 fetch；没有原生兼容 OpenAI 模型协议（Sonar 是另一套 API）；无公开免费层确认。GA/Beta：Search API 为 GA（文档未标 beta）。
7. **官方链接**：
   - https://docs.perplexity.ai/api-reference/search-post
   - https://docs.perplexity.ai/docs/search/quickstart
   - https://perplexity.ai/api-platform

---

### 2.10 xAI Grok

1. **形态**：Server-side tool（Responses API）；旧 Chat Completions `search_parameters`（live search）仍存在。
2. **接入面**：
   - Endpoint：官方页面 curl 示例为 `POST https://api.grok.com/v1/responses`（旧文档/定价页示例为 `https://api.x.ai/v1/responses` 或 `https://api.x.ai/v1`；**域名迁移/当前推荐 baseUrl 待核实**）。
   - 工具声明：`tools: [{"type":"web_search"}]`；参数：`filters.allowed_domains`（最多 5）、`filters.excluded_domains`（最多 5，互斥）、`enable_image_understanding`（调用 `view_image`，按 `server_side_tool_usage` 计）、`enable_image_search`（图片以 Markdown 图片嵌入返回）、`user_location`（`approximate` + country/city/region/timezone）。
   - 响应：`response.citations`（URL 列表，流式只在最后块返回）；`server_tool_call`/`web_search_call`；文本含内联图片 Markdown（若开 image search）。
   - 旧 Live Search（Chat Completions）：请求 `search_parameters: {mode:"off"|"auto"|"on", sources, return_citations:true, from_date, to_date}`；$25/1,000 sources；`response.usage.num_sources_used`。
3. **鉴权与凭据**：复用模型 key，`Authorization: Bearer $XAI_API_KEY`；环境变量 `XAI_API_KEY`。
4. **计费/额度**：Responses `web_search` **$5/1,000 calls** + 模型 token（官方 Pricing 页 `Web Search` $5/1k calls；Image Search 同价；`view_image` 按图片 token 计）；X Search 另计（$5/1k posts、$10/1k profiles，2026-09-21 起按抓取量）；旧 Live Search $25/1,000 sources。无公开免费额度。
5. **与 nexora 抽象的可用性**：
   - 不能直接 `implements WebSearchBackend`。
   - 现有 `openai-responses` kind **协议兼容**（baseUrl 改到 xAI 即可复用模型请求），但需扩请求层声明 `web_search` 与响应解析 citations/server_tool_call；**注意 baseUrl 域名与认证兼容性需核实**。
   - 路由：`xai`/`grok` provider → xAI server-side。
6. **风险与限制**：`allowed_domains`/`excluded_domains` 互斥且各最多 5 个（远少于 OpenAI/Anthropic）；无独立 fetch，但文档称 `web_search` 可 browse web pages；旧 `search_parameters` 与新 Responses 工具参数不能混用；`citations` 在流式只在最后块给出；`api.x.ai` 与 `api.grok.com` 域名并存（待核实）；定价页文本出现「SpaceXSI / api.grok.com」等新命名，接入前需核对官方控制台。GA/Beta：Responses `web_search` 为 GA 工具（文档未标 beta）。
7. **官方链接**：
   - https://docs.x.ai/developers/tools/web-search （当前解析到 https://docs.grok.com/developers/tools/web-search ）
   - https://docs.x.ai/developers/pricing
   - https://docs.xai.ac.cn/docs/guides/live-search （中文镜像/旧 Live Search 文档）

---

### 2.11 Kimi / Moonshot

1. **形态**：**两种都有**。
   - 主动 API：`POST /v1/tools/search`（Basic）、`POST /v1/tools/search_pro`（Pro）、`POST /v1/tools/fetch`（网页抓取）。
   - Server-side：Responses API `POST /v1/responses` 加 `tools: [{"type":"web_search"}]`；Formula API 官方工具 `moonshot/web-search:latest`（`POST /v1/formulas/{uri}/fibers`，旧 Chat Completions `$web_search` builtin_function 已宣布下线，历史兼容性待核实）。
2. **接入面**：
   - Base：`https://api.moonshot.cn/v1`（国际站 `platform.kimi.ai` 域名/价格见官方，待核实）。
   - `/v1/tools/search`：请求 `text_query`（必填）、`limit`（1~20，默认 5）、`timeout_seconds`（1~60）、`include_content`（默认 false，true 时 `text` 返回正文）；响应 `search_results[]`：`title`、`url`、`snippet`、`text`、`date`、`site_name`、`authority`、`mime`、`icon`。无结果为空数组；400/401/403/408/429/500/502/504。
   - `/v1/tools/search_pro`：请求 `text_query`、`limit`、`timeout_seconds`、`sites`（最多 5 个站点 OR）、`time_window`（`start`/`end`，支持 YYYY / YYYY-MM / YYYY-MM-DD）；响应 `search_results[]` 含 `chunks[]`（`text`、`score`，按相关性排序）与 `authority`。
   - `/v1/tools/fetch`：请求 URL；响应 `title`、`markdown`（正文 Markdown，不含图片/视频）；404 `markdown_not_found`；失败/空正文不计费。
   - Responses `web_search`：响应 `output` 出现 `web_search_call` 计费；支持 `search_content_types` 含 `image`（图片搜索不额外收费）；具体响应 schema 见 Responses API 文档（未逐字段抓取，接入前以官方 responses API 文档为准）。
3. **鉴权与凭据**：复用 `MOONSHOT_API_KEY`（Bearer）；环境变量 `MOONSHOT_API_KEY`。
4. **计费/额度**（官方定价页）：
   - Basic `/v1/tools/search`：¥0.01/次（国际站 $0.002/call）。
   - Pro `/v1/tools/search_pro`：¥0.015/次（$0.003/call）。
   - Fetch `/v1/tools/fetch`：¥0.01/次（$0.002/call）。
   - Responses `web_search`：¥0.03/次（$0.005/call）；仅实际出现 `web_search_call` 计费；图片搜索同价。
   - Formula `web-search`：¥0.03/次（$0.005/call）。
   - 失败、空结果、空正文、模型未触发搜索均不计费；模型 token 另计。无公开免费额度。
5. **与 nexora 抽象的可用性**：
   - **可直接 `implements WebSearchBackend`**，且是 A 类最贴合：
     - `search()` → `/v1/tools/search`（或可配置使用 `search_pro`；`snippet`/`text`/`chunks` 映射到 `snippet`/`summary`，`site_name`、`date`、`authority` 均有对应字段）。
     - `fetch()` → `/v1/tools/fetch`（`markdown`→`content`，`title`→`title`）。
   - 无需新 provider kind（现有 `openai-chat` 可承载 Kimi 模型调用）；搜索后端复用 `MOONSHOT_API_KEY`。
   - 路由：`kimi`/`moonshot` provider → Kimi 后端；需替换 hardcode 路由。
6. **风险与限制**：`/v1/tools/search` 不会自动改写查询词，查询质量决定结果；Pro 的 `sites` 最多 5 个；`limit` 最大 20；`timeout_seconds` 最大 60；`fetch` Markdown 不含图片/视频；网页正文受目标站反爬/登录限制；Responses `web_search` 与独立 REST 是两套计费/行为；历史 `$web_search` 工具已弃用；国际站与国内站价格/域名不同；429 有 `X-RateLimit-*` 头。GA/Beta：三个 REST API 与 Responses web_search 均为正式计费能力（文档未标 beta）。
7. **官方链接**：
   - https://platform.moonshot.cn/docs/api/tools-search
   - https://platform.moonshot.cn/docs/guide/best-practices-for-web-search
   - https://platform.kimi.com/docs/pricing/websearch
   - https://platform.kimi.com/docs/guide/use-official-tools
   - https://platform.kimi.ai/docs/pricing/websearch

---

### 2.12 Microsoft Copilot / Microsoft Foundry（Web IQ、Grounding with Bing）

> 说明：**消费端 Microsoft Copilot / M365 Copilot 没有对外公开的 `web_search` 模型 API**；开发者可用的是 Microsoft Foundry 的托管工具与 Microsoft Web IQ API。原 ADR 表中的「Microsoft Copilot ✅ 底层 Bing」需要拆开看。

1. **形态**：
   - **主动 API**：Microsoft Web IQ（`POST /v3/search/web`、`POST /v3/browse` 等），GA。
   - **Server-side / 托管工具**：Microsoft Foundry Agent Service 的 Web Search 工具（直接加到 prompt agent / Responses API 时底层为 **Web IQ**；加到 toolbox 时用 **Grounding with Bing Search**）以及 Grounding with Bing Search / Custom Search。
   - 旧 Bing Search API v7 已于 2025-08-11 退役，不可新接入。
2. **接入面**：
   - Web IQ Web Search：`POST https://api.microsoft.ai/v3/search/web`，Header `x-apikey` 或 `Authorization: Bearer <Entra ID token>`；请求 `query`（≤1000 字符，支持 `site:`/`-site:`）、`maxResults`（1~50，默认 10）、`language`、`region`、`location`（`lat:..;long:..`）、`freshness`（day/week/month/year 或 ISO 区间）、`contentFormat`（默认 `passage`；`text`/`html`/`markdown` 仅对拥有 full document access 的应用开放，否则 403）、`maxLength`（默认 3000，full document access 10000，最大 500000）、`safeSearch`（默认 strict）、`includeSites`/`excludeSites`（≤250）、`scopeName`、`failOnMissingScope`。响应 `webResults[]`：`title`、`url`、`content`、`crawledAt`、`lastUpdatedAt`、`language`、`isAdult`、`clickUrl` 等；`querySignals`、`riskLevel`、`traceId`。**无 `snippet` 字段**。
   - Web IQ Browse：`/v3/browse`，从实时 URL 提取内容。
   - Foundry Grounding with Bing Search：作为 Azure AI Foundry Agent 的资源/工具连接，不是模型请求体里的通用 tool 声明；输出仅通过模型回答中的 citations 与 Bing query link 暴露，**开发者与最终用户无法直接访问原始 Bing 结果内容**，且必须按 Microsoft Use and Display Requirements 保留引用。
3. **鉴权与凭据**：Web IQ 用独立 API key（`x-apikey`）或 Entra ID token（`Authorization: Bearer`），需付费 Azure 订阅与 Web IQ 资源；**不是**复用 OpenAI/Azure OpenAI 模型 key。Grounding with Bing 仅付费/按量 Azure 订阅可部署（赞助/免费额度订阅不可）。环境变量名官方未强制约定（待核实/需自定义，如 `WEB_IQ_API_KEY`）。
4. **计费/额度**：
   - Web IQ：`/web`、`/news`、`/images`、`/video`、`/places` **$7/1,000 calls**；`/browse` **$1/1,000 calls**；`/auto` $8/1,000、`/auto` advanced $9/1,000（2026-11-17 起计费）；Commerce 私有预览。
   - Grounding with Bing Search / Custom Search：**$14/1,000 transactions**，150 TPS、1,000,000 transactions/天。
   - 无公开免费额度。
5. **与 nexora 抽象的可用性**：
   - Web IQ **可直接 `implements WebSearchBackend`**：`search()` → `/v3/search/web`；`fetch()` → `/v3/browse`（需核对 `/v3/browse` 请求/响应字段，当前仅确认定价与用途；**字段待核实**）。
   - 但需**新增独立搜索凭据/配置**（与模型 key 不同），且受 Azure 订阅/条款限制；路由上不绑定模型 provider，可作为独立后端或兜底候选。
   - Foundry Grounding with Bing **不适合**直接接入 `WebSearchBackend`：只能作为 Foundry Agent 平台工具，结果不返回给应用，无法拿到 URL 列表/正文。
6. **风险与限制**：Web IQ 默认 `passage` 最多 3000 字符，`markdown`/完整文档需 full document access 资格；**Web IQ 条款禁止在窄例外（如逐用户聊天历史）之外缓存/存储结果内容**（第三方对 FAQ 的总结，官方 FAQ 需复核，**待核实**）；Web IQ 数据可能流出 Azure 合规边界并受 Web IQ 条款约束；`contentFormat`/`maxLength` 必须每次显式设置；Bing Grounding 数据传输超出合规/地理边界，不适用 Microsoft DPA，且引用展示有强制要求；Copilot 消费端无 API；Bing Search API 已退役。GA/Beta：Web IQ web/browse 等 GA；Commerce private preview。
7. **官方链接**：
   - https://learn.microsoft.com/en-us/web-iq/reference/web-search
   - https://learn.microsoft.com/en-gb/web-iq/resources/pricing
   - https://bing.com/partners/businesses
   - https://learn.microsoft.com/zh-cn/azure/foundry/agents/how-to/tools/bing-tools
   - https://learn.microsoft.com/zh-cn/azure/foundry/agents/how-to/tools/web-search

---

### 2.13 Mistral

1. **形态**：**有内置 server-side 工具，但形态特殊**——Agents API / Conversations API 的 built-in connector 工具；**Chat Completions 不支持**。
2. **接入面**：
   - 工具：`web_search`（简单搜索）与 `web_search_premium`（搜索 + 新闻机构验证）；创建 Agent：`POST https://api.mistral.ai/v1/agents`，`tools: [{"type":"web_search"}]`；会话：`POST https://api.mistral.ai/v1/conversations`（`agent_id` + `inputs`）。
   - 响应：`outputs[]` 含 `type:"tool.execution", name:"web_search"` 与 `message.output` 的 `content[]`（`type:"text"` 与 `type:"tool_reference"`，含 `tool`、`title`、`url`、`source`，例如 `brave`）；`usage.connectors.web_search` 计数、`usage.connector_tokens`。文档还提到 `open_url` 工具（与 web_search 共用组织级域名过滤；参数细节**待核实**）。
   - 域名过滤：组织管理员可在控制台配置 allowlist/blocklist，过滤在结果进入模型前静默移除；被屏蔽域名的 `open_url` 返回 `451 Unavailable For Legal Reasons`。
3. **鉴权与凭据**：复用 `MISTRAL_API_KEY`；环境变量 `MISTRAL_API_KEY`。
4. **计费/额度**：官方 API Pricing 页只列模型/OCR/音频/嵌入等价格，**未列 web_search/web_search_premium 单价**（**待核实**；二手报道称 $30/1,000 calls 或约 0.2 元/次，不作为结论）。Le Chat/Vibe 订阅含有限 web searches（与 API 计费不同）。
5. **与 nexora 抽象的可用性**：
   - 不能直接 `implements WebSearchBackend`，也不能直接复用现有 `openai-chat`/`openai-responses`/`anthropic-messages`：官方明确 `web_search`/`web_search_premium` 只在 Conversations API 与 Agents API 工作，**不支持 Chat Completions**（因为 Chat Completions 响应不含工具返回的引用）。
   - 若要接入，需要新增 provider kind（Agents/Conversations 适配）或单独做一个调用 Agents/Conversations 的 server-side 适配层，改动量明显大于 A 类。
   - 原 ADR 把 Mistral 归「无搜索」需更正为「有原生搜索，但不在 Chat Completions，现有架构暂不适配」。
6. **风险与限制**：仅 Agents/Conversations API；Agent 有状态、需创建 agent_id，与 nexora 的无状态多 provider 请求模型不匹配；响应引用 `tool_reference` 含 url/title/source，但无原始正文/Markdown；无官方独立 fetch/search REST API；价格不透明（待核实）；组织级域名过滤由管理员配置，应用不可按请求覆盖（文档如此）；`web_search_premium` 依赖第三方新闻源验证；无公开免费 API 额度。GA/Beta：SDK 示例为 `client.beta.agents`，但 API 文档路径在 Studio/Agents 正式区；beta 状态**待核实**。
7. **官方链接**：
   - https://docs.mistral.ai/llms/studio/agents/agent-tools/websearch/llms.txt （页面路径 `/studio/agents/agent-tools/websearch`）
   - https://docs.mistral.ai/inference/pricing
   - https://mistral.ai/pricing

---

### 2.14 Cohere

1. **形态**：**无内置搜索工具（v2）**；v1 的 managed web-search connector 已弃用。
2. **接入面**：
   - v2 Chat API 只提供 RAG（调用方传 `documents`）与 function calling（客户端执行工具），无 `web_search` 工具或内置搜索端点；`citations`/`documents` 是 RAG 引用机制。
   - v1 `connectors=[{"id":"web-search"}]` 方式已于 **2025-09-15** 弃用，官方指引改用 multi-step tool use。
3. **鉴权与凭据**：`COHERE_API_KEY`（官方示例用 `api_key`/`$API_KEY`，SDK 惯例 `COHERE_API_KEY`）。
4. **计费/额度**：无原生搜索计费项；模型按 token 计费。无搜索免费额度。
5. **与 nexora 抽象的可用性**：只能作为**兜底**：由 nexora 的通用搜索后端（Tavily/Brave/SearXNG）提供 `web_search` 结果，再把结果作为工具结果/文档交给 Cohere 模型。不接原生。
6. **风险与限制**：无原生搜索、无官方抓取 API；v1 connector 已不可用；若用自建 search + RAG，需要自行处理引用/大小上限/prompt injection。
7. **官方链接**：
   - https://docs.cohere.com/v2/docs/tools
   - https://docs.cohere.com/docs/overview-rag-connectors （说明 connector 弃用）
   - https://docs.cohere.com/docs/command-a

---

### 2.15 其他（兜底类）

| 厂商/类型 | 形态 | 说明 |
|---|---|---|
| Meta Llama（开源权重）/ 本地模型（Ollama、vLLM 等） | 无 | 本身无厂商托管搜索，走通用兜底。 |
| 第三方中转/网关（OpenRouter、各类代理） | 取决于上游 | 中转常不透传 hosted tool / citations，且 baseUrl 非官方端点时不保证原生搜索可用（参考社区实现惯例）；默认走兜底。 |
| tokenlink（腾讯混元） | Server-side tool（网关实测） | ADR-0058 遗留项，已调研：网关接受并执行 `tools:[{"type":"web_search"}]`（返回 `web_search_call`）；非流式未见 citations/annotations，独立 search/fetch API 未发现；腾讯侧另有 TokenHub 联网搜索、WSA 元宝搜索独立 API、元宝联网问答 Agent。详见 `docs/spikes/tokenlink-hunyuan-web-search.md`；citations 与计费待核实 |

---

## 3. 总表（厂商 × 形态 × 端点/工具名 × 鉴权 × 计费 × 接入难度）

| 厂商 | 形态 | 端点 / 工具名 | 鉴权 / 环境变量 | 计费 / 额度 | 接入难度 & 归类 |
|---|---|---|---|---|---|
| OpenAI | Server-side tool | Responses `tools:[{"type":"web_search"}]`（legacy `web_search_preview`） | 复用 `OPENAI_API_KEY` | $10/1,000 calls + token；无公开免费额度 | **B**（复用 `openai-responses`，需扩请求/响应层） |
| Anthropic | Server-side tool | Messages `web_search_20250305` / `20260209` / `20260318`；`web_fetch_20250910`+ | 复用 `ANTHROPIC_API_KEY` | 搜索 $10/1,000 次 + token；fetch 无额外费、仅 token | **B**（复用 `anthropic-messages`，需扩请求/响应层） |
| Google Gemini | Grounding / server-side tool | Interactions `tools:[{"type":"google_search"}]`；`url_context` | 复用 `GEMINI_API_KEY` | Gemini 3+：5,000 次/月免费（共享）后 $14/1,000 查询；2.5：$35/1,000 grounded prompts；URL context 仅 token | **B+**（现有 3 种 kind 皆不适配，需新增 Gemini kind） |
| DeepSeek | 主动 API + server-side | 主动：`POST /v1/tools/search`、`/v1/tools/fetch`；server：`deepseek_web_search`、`deepseek_read_url` | 复用 `DEEPSEEK_API_KEY` | 主动：各 5 元/1,000 成功请求；server：免费仅 token | **已接入（A 类对照）**；可小幅增强、路由改为查表 |
| GLM 智谱 | 主动 API + 对话内工具 | 主动：`POST /paas/v4/web_search`、`/paas/v4/reader`；Chat：`{"type":"web_search","web_search":{...}}` | 复用平台 key（`ZHIPUAI_API_KEY` / `ZAI_API_KEY`，nexora 可覆盖） | 国内：search_std ¥0.01、search_pro ¥0.03、sogou/quark ¥0.05/次；国际 $0.01/use；Reader 单价待核实 | **A（首选）**，search+fetch 成对 |
| MiniMax | Server-side tool（Beta） | Anthropic `/anthropic/v1/messages` `web_search_20250305`；Responses `/v1/responses` `web_search`；另有 MCP `web_search` | 复用 `MINIMAX_API_KEY` | ¥0.03/次 + token；无公开免费额度 | **B**（Beta；复用 Anthropic/Responses 协议，需扩请求层） |
| StepFun 阶跃星辰 | 主动 API（搜索）；fetch 仅 MCP | `POST /v1/search`；StepSearch MCP `web_search`/`web_fetch` | 复用 `STEP_API_KEY`（文档另有 `STEPFUN_API_KEY`） | 0.04 元/次；MCP `web_fetch` 不单独计费 | **A-**（缺官方 REST fetch，需 fetch 兜底或能力降级） |
| Qwen 通义千问 | Server-side tool / grounding | Chat `enable_search` + `search_options`；Responses `{"type":"web_search"}`；Anthropic `web_search_20250305`；抓取 `web_extractor` / `web_fetch`（需 `web_search` + 思考模式 + 计费头） | 复用 `DASHSCOPE_API_KEY`（+ `DASHSCOPE_WORKSPACE`） | turbo 3 元/千次、max/agent/Responses/Anthropic 4 元/千次；前 2,000 次一次性免费；15 RPS | **B**（协议矩阵复杂，需扩请求层；Anthropic 端点需 workspace 子域） |
| Perplexity | 主动 API（仅搜索） | `POST /search`（Search API）；Agent API 另有 `web_search`/`fetch_url` | 独立 `PERPLEXITY_API_KEY` | web $5/1,000 成功请求；fast $1/1,000；无公开免费额度待核实 | **A-**（无 fetch；模型无关，可作通用后端/兜底候选） |
| xAI Grok | Server-side tool | Responses `tools:[{"type":"web_search","filters":{...}}]`；旧 Chat `search_parameters` live search | 复用 `XAI_API_KEY` | $5/1,000 calls + token；旧 live search $25/1,000 sources；X Search 另计 | **B**（复用 `openai-responses`，baseUrl 域名待核实） |
| Kimi / Moonshot | 主动 API + server-side | 主动：`POST /v1/tools/search`、`/v1/tools/search_pro`、`/v1/tools/fetch`；Responses `{"type":"web_search"}`；Formula `moonshot/web-search:latest` | 复用 `MOONSHOT_API_KEY` | Basic ¥0.01/次、Pro ¥0.015/次、Fetch ¥0.01/次、Responses/Formula ¥0.03/次（美元页 $0.002/$0.003/$0.002/$0.005） | **A（首选）**，search+fetch 成对；也可 B 走 Responses |
| Microsoft Copilot / Foundry | 主动 API（Web IQ）+ 托管工具（Grounding with Bing / Foundry Web Search） | Web IQ：`POST /v3/search/web`、`/v3/browse`；Foundry：Grounding with Bing Search / Web Search tool（agent 平台工具） | Web IQ 独立 key（`x-apikey`）或 Entra token，非模型 key；env 名待约定 | Web IQ：search/news/images $7/1,000，browse $1/1,000；Grounding Bing $14/1,000 transactions | **A（需独立凭据/合同）**；Foundry Grounding 不适合直接接 |
| Mistral | Server-side 工具（仅 Agents/Conversations API） | Agents `POST /v1/agents` + Conversations `POST /v1/conversations`，`tools:[{"type":"web_search"}]` / `web_search_premium`；`open_url`（待核实） | 复用 `MISTRAL_API_KEY` | 官方定价页未列，**待核实**（二手称 $30/1,000 calls） | **B-/不推荐当前接**（不支持 Chat Completions，需新 provider kind） |
| Cohere | 无（v2） | 无；v1 `web-search` connector 已于 2025-09-15 弃用 | `COHERE_API_KEY` | 无搜索计费项 | **兜底**（当前不做） |
| Meta Llama / 本地模型 / 第三方中转 | 无 / 不确定 | 无 | — | — | **兜底**（当前不做） |
| tokenlink（腾讯混元） | Server-side tool（已确认） | 网关 `https://tokenlink.woa.com/openapi/v1/responses` `tools:[{"type":"web_search"}]` 实测可用（返回 `web_search_call` + `usage.tool_usage.web_search_call`）；非流式未见 `annotations`；独立 search/fetch API 未见 | 复用 `TOKENLINK_API_KEY`（`openai-responses`） | 待网关确认（上游 TokenHub 口径轻量版 7 元/千次、标准版 12 元/千次） | **B**（复用 `openai-responses`，需扩请求/响应层；详见 `docs/spikes/tokenlink-hunyuan-web-search.md`） |

---

## 4. 推荐分批接入顺序

### 4.1 A 类：主动 API 优先（改动小，直接实现 `WebSearchBackend`）

1. **第一批（P0，结构最贴合，几乎照搬 DeepSeek 适配器）**
   - **Kimi / Moonshot**：`/v1/tools/search`（+ 可选 `search_pro`）与 `/v1/tools/fetch`；结果字段（title/url/snippet/text/site_name/date/authority）与 `WebSearchResult` 几乎一一对应；fetch 返回 Markdown；计费透明（¥0.01~0.03/次）。风险主要在 70 字查询建议/`chunks` 映射/国际站差异。
   - **GLM 智谱**：`/paas/v4/web_search` + `/paas/v4/reader`；字段映射清晰；需要决定走国内站还是 Z.AI 国际站（引擎编码、Base URL、计价不同）；Reader 单价待核实但不阻塞适配器开发（可按次+未知成本展示或要求用户确认）。
2. **第二批（P1，仅搜索或需独立凭据，先解决 `fetch` 策略）**
   - **StepFun**：`/v1/search` 搜索质量/信源适合编程/研究，0.04 元/次；但官方 REST 无 fetch（仅 MCP `web_fetch`）。接入前需决定：扩展 `WebSearchBackend` 的能力声明（允许 `fetch` 不可用）或统一用通用 HTTP 抓取补齐。
   - **Perplexity**：Search API 质量高、模型无关、支持多 query/过滤；但无 fetch，且定位更像「通用搜索后端/兜底候选」。若要接入，建议放在通用兜底层而不是厂商路由（因为不依赖 nexora 模型 provider）。
   - **Microsoft Web IQ**：search + browse 成对，但需要付费 Azure 订阅、独立 key/Entra 鉴权、`/v3/browse` 字段待核实，且有条款限制结果缓存/存储；作为企业用户可选项，默认不急着上。
3. **现有 DeepSeek 后端的小幅增强（不新增厂商）**
   - 解析 `content`/`rerank_score`/`site_icon`，支持 `need_content`、`ori_question`、`localization`；把路由从 `provider-runtime.ts:254-270` 硬编码改为可配置的「provider → 后端」映射（为后续 A/B 类做准备）。

### 4.2 B 类：server-side tool（需扩 `ModelProvider` 请求/响应层，单列排期）

> 建议统一设计：在 `ModelProvider` 增加「hosted/server tool 声明」与「工具结果/引用事件」投影，而不是把厂商协议细节泄漏进 `WebSearchBackend`。同时保留 nexora 自己的 `web_search`/`web_fetch` 客户端工具，避免换模型后行为断层。

1. **P0**：**OpenAI**（`openai-responses` 已存在，用户量大；`web_search` GA 且文档完整；需处理 `web_search_call`/annotations/sources 与 `max_tool_calls` 预算）。
2. **P0**：**Anthropic**（`anthropic-messages` 已存在；`web_search_20250305` + `web_fetch_20250910` 是 Claude Code 同款能力；需处理 `pause_turn`、加密块回传、`max_uses`、版本差异与 ZDR 配置）。
3. **P1**：**xAI Grok**（`openai-responses` 协议兼容；$5/1,000；域名过滤仅 5 个；baseUrl 域名 x.ai vs grok.com 待核实）；**MiniMax**（Beta，`web_search_20250305`/`web_search`，¥0.03/次；复用 Anthropic/Responses 协议但需标注 Beta 不稳定风险）。
4. **P1/P2**：**Qwen**（覆盖 DashScope 用户；`openai-chat` + `enable_search` 扩展字段或 Responses/Anthropic `web_search`；协议矩阵复杂、15 RPS 静默跳过、Anthropic 端点需 workspace 子域与计费头，建议单独切片）。
5. **P2**：**Google Gemini**（用户需求明确时再做；需新增 provider kind 适配 Interactions API，支持 `google_search` + `url_context`；免费额度 5,000 次/月对个人友好，但按查询计费需做好预算）。
6. **P3 / 暂缓**：**Mistral**（仅 Agents/Conversations API 支持 web_search，与现有无状态 provider 模型不兼容；除非未来新增 Agents API kind，否则不推荐现在接）。

### 4.3 兜底类（列出即可，当前不做）

- **Cohere**、**Meta Llama 开源权重 / 本地模型**、**第三方中转/网关**。tokenlink（腾讯混元）已确认网关侧支持 Responses `web_search` server-side tool（见 `docs/spikes/tokenlink-hunyuan-web-search.md`），归入 B 类适配（不是兜底）；其 citations 透传与独立 search/fetch API 待核实。
- 兜底候选：Tavily / Brave / SearXNG（ADR-0058 原方案）；**Perplexity Search API** 可作为新增兜底候选（如果希望补齐无原生搜索模型的体验，但同样缺 fetch）。

---

## 5. 明确「不能 / 不推荐」接的项

1. **Cohere**：v2 无内置 web search，v1 connector 已弃用 → 只能兜底，不要为它做原生适配。
2. **Mistral（当前架构下）**：内置 `web_search`/`web_search_premium` **不支持 Chat Completions**，只在 Agents/Conversations API 可用；现有 3 种 provider kind 都接不了，强行适配会引入有状态 Agent 模型 → 暂不推荐；不要误以为其「无搜索」而直接走兜底，也不要试图用 Chat Completions 声明 `web_search`（官方明确不支持）。
3. **Microsoft Copilot 消费端 / M365 Copilot**：无公开模型 web_search API，不要按「Copilot=底层 Bing」直接接；Bing Search API v7 已退役；Grounding with Bing Search 的输出不直接给应用且仅 Azure 付费订阅可用，**不能直接实现 `WebSearchBackend`**；如确实需要微软搜索，只考虑 Web IQ 独立 API（独立 key、费用与条款风险）。
4. **Gemini 走 OpenAI 兼容端点**：Google 明确 OpenAI 兼容端点不支持 `google_search`/托管工具；不要在 `openai-chat`/`openai-responses` 上硬塞 `googleSearch`/`google_search`，必须走原生 Gemini provider kind（Interactions API）。
5. **DeepSeek server-side 作为主搜索通道**：`deepseek_web_search` 不能通过 `tool_choice` 强制、不支持域名/地域过滤、不能与其他 server tools 混用、正文加密不可见且不能续写；已有主动 API 更可控，**不推荐替换现有一期实现**。
6. **Qwen `web_extractor` / Anthropic `web_fetch` 作为通用抓取依赖**：必须同时开 `web_search` + 思考模式（Responses）或 Claude Code 计费头（Anthropic），且受模型支持矩阵限制，脆弱且计费不透明；不推荐作为 `web_fetch` 的默认后端。
7. **MiniMax Server Tools 作为核心稳定能力**：官方明确 Beta、参数可能随时调整，且目前仅 `web_search`；只建议在明确可接受 Beta 风险的场景后置接入。
8. **xAI 旧 `search_parameters` Live Search**：与 Responses `web_search` 是两套协议/计费（$25/1,000 sources vs $5/1,000 calls），不要混用；新接入应统一用 Responses `web_search`。
9. **Perplexity Sonar / Agent API 当作 `WebSearchBackend` 的 search**：它们返回的是模型生成答案/带工具调用，不是结构化搜索结果；如要接 Perplexity 应使用 Search API (`POST /search`)。
10. **将结果缓存/存储违反条款的厂商**：Microsoft Web IQ 条款对缓存/存储结果有限制（待核实细读），接入前必须确认与 nexora 会话历史/日志策略的兼容性。

---

## 6. 待核实清单（接入前必须回源确认）

- [ ] **xAI baseUrl**：官方文档出现 `api.x.ai` 与 `api.grok.com` 两个域名，需确认当前推荐 endpoint、密钥适用范围与模型列表。
- [ ] **Mistral 工具价格**：官方 API Pricing 页未列 `web_search`/`web_search_premium` 单价；需查控制台账单/合同价。`open_url` 工具参数与返回结构亦需确认。
- [ ] **GLM Web Reader 单价**：国内定价页只列 Search 四档，未列 Reader；需在控制台/商务确认，不能默认免费。国内/国际站搜索引擎编码（`search_std`/`search_pro` vs `search-prime`/`search_pro_jina`）也不一致。
- [ ] **Perplexity 免费额度与默认 `max_tokens_per_page`**：官方定价/API 页未明示免费层与默认值。
- [ ] **Microsoft Web IQ `/v3/browse` 请求/响应字段**、full document access 资格、缓存/存储条款细则、认证（x-apikey vs Entra）在 nexora 中的凭据模型。
- [ ] **StepFun REST fetch**：官方 REST 文档只有 `/v1/search`；`web_fetch` 仅见 StepSearch MCP。需确认是否存在未公开/计划中的 REST fetch，及 451 审核码等行为。Key 环境变量 `STEP_API_KEY` vs `STEPFUN_API_KEY` 统一口径。
- [ ] **MiniMax**：是否存在官方独立搜索 REST API（当前仅见 Server Tools 与 Coding Plan MCP）；国际站价格/币种；`pause_turn` 与内容字段的完整 schema。
- [ ] **Qwen**：Anthropic 兼容端点对 `web_search` 的稳定性和计费头要求；阿里云 AI 搜索开放平台独立联网搜索 API 是否与百炼同 key/同账号；英文查询触发搜索的改进状态。
- [ ] **Kimi Responses `web_search` 完整响应 schema**（`web_search_call`/`annotations`/`search_content_types`）及国际站域名；旧 `$web_search` 下线后的兼容窗口。
- [ ] **Google Gemini 免费额度/模型矩阵变化**（Gemini 3+ 共享 5,000 次/月，2026 年后是否调整）；Gemini OpenAI 兼容端点的未来支持计划。
- [x] **tokenlink（腾讯混元）**（2026-12-22 已调研，见 `docs/spikes/tokenlink-hunyuan-web-search.md`）：网关 Responses `tools:[{"type":"web_search"}]` 实测可执行搜索（返回 `web_search_call`/`usage.tool_usage.web_search_call`），归 B 类 server-side tool；待核实项：非流式未返回 `annotations`/`url_citation`、流式事件与 `search_source`/`search_context_size` 是否透传、网关计费与是否需开通插件、是否存在独立 search/fetch REST API。另记录腾讯侧 WSA 元宝搜索（独立 search API，计费口径冲突待核实）与元宝联网问答 Agent（端到端问答，计费待核实）。

---

## 7. 官方文档索引（本次核对使用）

- OpenAI Web search guide: https://developers.openai.com/api/docs/guides/tools-web-search/
- OpenAI Pricing: https://openai.com/api/pricing/
- Anthropic Web search tool: https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool
- Anthropic Web fetch tool: https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool
- Anthropic Server tools: https://platform.claude.com/docs/en/agents-and-tools/tool-use/server-tools
- Gemini Grounding with Google Search: https://ai.google.dev/gemini-api/docs/google-search
- Gemini URL context: https://aistudio.google.com/docs/url-context
- Gemini API pricing: https://ai.google.dev/gemini-api/docs/pricing
- Vertex AI pricing: https://cloud.google.com/vertex-ai/generative-ai/pricing
- DeepSeek 网页搜索与抓取: https://api-docs.deepseek.com/zh-cn/guides/search
- DeepSeek 联网工具: https://api-docs.deepseek.com/zh-cn/guides/web_tools/
- GLM 联网搜索指南: https://docs.bigmodel.cn/cn/guide/tools/web-search
- GLM Web Search API: https://docs.bigmodel.cn/api-reference/%E5%B7%A5%E5%85%B7-api/%E7%BD%91%E7%BB%9C%E6%90%9C%E7%B4%A2
- GLM API 定价: https://docs.bigmodel.cn/cn/guide/start/pricing
- Z.AI Web Search: https://docs.z.ai/api-reference/tools/web-search
- Z.AI Web Reader: https://docs.z.ai/api-reference/tools/web-reader
- Z.AI Pricing: https://docs.z.ai/guides/overview/pricing
- MiniMax Server Tools: https://platform.minimax.cn/docs/guides/server-tools
- MiniMax Pricing Overview: https://platform.minimax.cn/docs/pricing/overview
- MiniMax M Plan MCP: https://platform.minimax.io/docs/m-plan/mcp-guide
- StepFun 网页搜索 API: https://platform.stepfun.com/docs/zh/api-reference/Search/search
- StepFun 网络搜索指南: https://platform.stepfun.com/docs/zh/guide/web_search
- StepFun StepSearch MCP: https://platform.stepfun.com/docs/zh/guides/developer/search-mcp
- StepFun API 定价: https://platform.stepfun.com/docs/zh/guides/pricing/details
- 阿里云百炼 联网搜索: https://docs.bailian.console.aliyun.com/zh/model-studio/web-search
- 阿里云百炼 网页抓取: https://docs.bailian.console.aliyun.com/zh/model-studio/web-extractor
- 千问 AI 平台计费说明: https://platform.qianwenai.com/docs/developer-guides/getting-started/pricing
- 阿里云 AI 搜索开放平台计费: https://help.aliyun.com/zh/open-search/search-platform/product-overview/billing-methods-and-billing-items
- Perplexity Search API: https://docs.perplexity.ai/api-reference/search-post
- Perplexity API Platform: https://perplexity.ai/api-platform
- xAI Web Search: https://docs.x.ai/developers/tools/web-search （解析到 https://docs.grok.com/developers/tools/web-search ）
- xAI Pricing: https://docs.x.ai/developers/pricing
- xAI Live Search (中文): https://docs.xai.ac.cn/docs/guides/live-search
- Kimi 联网搜索 Basic: https://platform.moonshot.cn/docs/api/tools-search
- Kimi 联网搜索最佳实践: https://platform.kimi.com/docs/guide/best-practices-for-web-search
- Kimi 联网搜索定价: https://platform.kimi.com/docs/pricing/websearch （国际站 https://platform.kimi.ai/docs/pricing/websearch ）
- Kimi 官方工具/Formula: https://platform.kimi.com/docs/guide/use-official-tools
- Microsoft Web IQ Web Search reference: https://learn.microsoft.com/en-us/web-iq/reference/web-search
- Microsoft Web IQ pricing: https://learn.microsoft.com/en-gb/web-iq/resources/pricing
- Grounding with Bing pricing: https://bing.com/partners/businesses
- Microsoft Foundry Web Search tool: https://learn.microsoft.com/zh-cn/azure/foundry/agents/how-to/tools/web-search
- Microsoft Foundry Bing tools: https://learn.microsoft.com/zh-cn/azure/foundry/agents/how-to/tools/bing-tools
- Mistral Websearch: https://docs.mistral.ai/llms/studio/agents/agent-tools/websearch/llms.txt
- Mistral Pricing: https://docs.mistral.ai/inference/pricing
- Cohere Tool Use (v2): https://docs.cohere.com/v2/docs/tools
- Cohere RAG Connectors（含弃用说明）: https://docs.cohere.com/docs/overview-rag-connectors
- TokenHub 联网搜索: https://cloud.tencent.com/document/product/862/132358
- TokenHub 模型价格（联网搜索轻量版 7 元/千次、标准版 12 元/千次）: https://cloud.tencent.com/document/product/862/130055
- TokenHub 迁移指南: https://cloud.tencent.com/document/product/1823/131382
- 混元 API 对话（EnableEnhancement/SearchInfo/Citation）: https://tengxunhunyuan.apifox.cn/6148232m0
- 腾讯云元宝搜索 SearchPro: https://cloud.tencent.com/document/product/1806/121811
- 腾讯云元宝搜索计费概述: https://cloud.tencent.com/document/product/1806/121798
- 元宝搜索 AI 工具接入方式: https://cloud.tencent.com/document/product/1806/140541
- 元宝联网问答 Agent 接口文档: https://cloud.tencent.com/document/product/1849/142342
- tokenlink（腾讯混元）专项调研: `docs/spikes/tokenlink-hunyuan-web-search.md`
