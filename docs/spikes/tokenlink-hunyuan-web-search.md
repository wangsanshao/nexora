# tokenlink（腾讯混元）联网搜索能力与接入方案调研

- 调研日期：2026-12-22
- 任务：`tokenlink-hunyuan-websearch-survey`（文档任务，不改业务代码）
- 基线：`main` / `77b58c902e8e9297bf17b8d224fd42464b8834e7`
- 关联：`docs/spikes/web-search-vendors.md`、`docs/adr/ADR-0058-web-search.md`、`packages/nexora/src/ports/web-search.ts`、`packages/nexora/src/adapters/model/openai-responses-request.ts`、`packages/nexora/src/adapters/model/openai-responses-model-provider.ts`、`packages/nexora/src/cli/provider-runtime.ts`、`packages/nexora/src/application/model/provider-registry.ts`
- 方法：WebSearch/WebFetch 读取腾讯云官方文档（cloud.tencent.com）、混元 API 文档；对 tokenlink 做最小化只读探测（只判断 `TOKENLINK_API_KEY` 是否存在，未打印密钥；仅少量请求）。官方文档无法确认的字段/价格明确标注「待核实」，不采信二手价作结论。

> 说明：本文价格、端点、字段均以 2026-12-22 官方文档核对结果和当日 tokenlink 实测为准；厂商文档与网关行为可能变化，接入前需回源复核。

---

## 0. 结论摘要（TL;DR）

1. **腾讯混元侧「有」联网搜索，但分多个产品/形态，不是单一 API**：
   - **混元旧版 API 的「AI 搜索 / 功能增强插件」**：`EnableEnhancement`（未传默认开启，`hunyuan-lite` 不支持）+ `SearchInfo` + `Citation` + `EnableSpeedSearch` + `ForceSearchEnhancement`；命中搜索时返回 `SearchInfo.SearchResults`（`Index`/`Title`/`Url`）等。属于 **server-side 请求内开关**（Chat 协议）。注意：原平台正在迁移下线，官方建议迁到 TokenHub。
   - **TokenHub 联网搜索（新平台，hy4 / hy4-flash / hy3 等）**：**server-side tool**。Responses API `tools: [{"type":"web_search", "search_source"?, "search_context_size"?, "user_location"?}]`；Chat API `web_search_options: {enable: true, ...}`；Message API `tools: [{"type":"web_search_20250305","name":"web_search"}]`。计费：轻量版 **7 元/千次**、标准版 **12 元/千次**；300 RPM；广州地域；需在控制台开通「联网搜索」插件开关。
   - **腾讯云元宝搜索（WSA）独立 API**：**主动搜索 API**。`POST https://wsa.tencentcloudapi.com`（AK/SK 签名，`Action=SearchPro`、`Version=2025-05-08`）或服务 API KEY 方式 `POST https://api.wsa.cloud.tencent.com/SearchPro`（`Authorization: Bearer <服务 API Key>`）；另有远程 MCP `https://api.wsa.cloud.tencent.com/Mcp`。返回 `Pages`（字符串数组，元素为 JSON 字符串：`title`/`date`/`url`/`passage`/`content`/`site`/`score`/`authority_level` 等）。计费：官方计费页写**通用版 4 元/千次、旗舰版 26 元/千次**（检索页快照与二手文章另有 14/20/26、18/46/60/80 等口径，**待核实**，以控制台/计费页为准）。
   - **元宝联网问答 Agent**：**端到端问答 API**（`POST https://agentapi.tybas.cloud.tencentcs.com/openapi/v1/chat/completions`，`Authorization: Bearer` + `X-Agent-Id`），一次返回模型总结答案 + `references`；`web_search_options.search_mode=auto|force`、`citation.enabled=true`；3 QPS。不是可挂到任意模型的工具，计费**待核实**。
   - **独立 Fetch / 网页抓取 REST API**：未找到腾讯云/混元官方独立的「URL → Markdown」REST 端点。WSA `SearchPro` 支持 `NeedContent: true` 返回 `content` 全文（默认截断），但不等于通用 fetch API；元宝 Agent/TokenHub 也无对外 fetch 端点。**独立 fetch 能力：待核实 / 暂未发现**。
2. **tokenlink 网关侧：已确认（实测）支持 Responses API server-side `web_search`**：
   - `GET https://tokenlink.woa.com/openapi/v1/models` 返回 `hy4`、`hy4-flash`（`owned_by: TokenLink`），`supported_parameters` 含 `tools`/`tool_choice` 等，未显式声明搜索字段。
   - `POST https://tokenlink.woa.com/openapi/v1/responses` + `tools: [{"type":"web_search"}]` 被接受；实测触发返回 `output[0] = {"type":"web_search_call","status":"completed","action":{"type":"search","query":"...","queries":["..."]}}`，`usage.tool_usage.web_search_call = 1`，回答使用了实时搜索结果。
   - 但**探针中非流式响应没有 `annotations`（`url_citation`）字段**（TokenHub 官方文档声明有）；模型把来源链接直接写进回答正文。是否流式/特定参数下返回 `url_citation` **待核实**。
   - 网关对未知工具类型（如 `{"type":"bogus_tool_type"}`）也返回 HTTP 200 并回显、忽略，**不能以「请求被接受」判定搜索成功**，必须以 `web_search_call` / 实际回答为准。
3. **接入建议**：
   - **推荐顺序**：① 若要「用 tokenlink provider 时还能联网」→ 走 **server-side `web_search` hosted tool**（扩展现有 `openai-responses` 请求/响应层）；② 若要「模型无关、结构化来源、可做 `WebSearchBackend`」→ 接 **WSA 元宝搜索 SearchPro**（新增独立 `WebSearchBackend` + 凭据 + 路由表，处理 `fetch` 缺失）；③ 元宝联网问答 Agent 不推荐作为 `WebSearchBackend`；④ 混元旧版 `EnableEnhancement` 随原平台下线，不建议新接入。
   - 当前 **`web-search-vendors.md` / ADR-0058 中 tokenlink 不应再标「无搜索或未核实」**：应标为「已确认网关侧支持 server-side `web_search`；结构化 citations 与独立 search/fetch API 待核实」。

---

## 1. 腾讯混元侧联网搜索能力（形态对比）

### 1.1 三种形态对比表

| 形态 | 官方产品/入口 | 协议与端点 | 请求关键字段 | 响应/来源结构 | 鉴权 | 计费 / 额度 | 适合 nexora 的接入方式 |
|---|---|---|---|---|---|---|---|
| **A. 混元旧版 API 搜索插件（功能增强）** | 腾讯混元大模型 API（旧平台，将下线） | Chat 风格：`hunyuan.tencentcloudapi.com` `Action=ChatCompletions` 等（官方 Apifox 文档） | `EnableEnhancement`（默认 true；`hunyuan-lite` 不支持）、`SearchInfo: true`、`Citation: true`、`EnableSpeedSearch`、`ForceSearchEnhancement`、`EnableDeepSearch` | 命中搜索时返回 `SearchInfo`：`SearchResults[]`（`Index`/`Title`/`Url`）、`Outline`、`Mindmap`、`RelevantEvents`、`RelevantEntities`、`Timeline`；`Citation` 在正文加角标 | 腾讯云 API 鉴权（SecretId/SecretKey 签名） | 官方页面未单列搜索单价，写「按总 Token 数量计费」；搜索插件是否另计费**待核实**；且**原平台联网搜索随平台下线** | **不推荐**（旧平台下线；且属旧 protocol，nexora 无对应 kind） |
| **B. TokenHub 联网搜索** | 大模型服务平台 TokenHub（含 `hy4`/`hy4-flash`/`hy3` 等） | `https://tokenhub.tencentmaas.com/v1`：Responses `/v1/responses`、Chat `/v1/chat/completions`、Message `/v1/messages` | Responses：`tools:[{"type":"web_search","search_source"?:"lite"|"standard","search_context_size"?:"low"|"medium"|"high","user_location"?}]`；Chat：`web_search_options:{"enable":true,...}`；Message：`tools:[{"type":"web_search_20250305","name":"web_search"}]` | Responses：`output` 含 `web_search_call`（`action.query`）、`message`（`content[].annotations` 为 `url_citation`：`index`/`url`/`title`/`start_index`/`end_index`）；Chat：`choices[0].message.search_results[]`（`index`/`url`/`name`/`snippet`/`site`）；Message：`server_tool_use` + `web_search_tool_result`；用量：`usage.tool_usage.web_search_call`（Message 为 `usage.server_tool_use.web_search_requests`） | TokenHub API Key（Bearer；Message 用 `x-api-key`） | 按搜索次数：轻量版 **7 元/千次**、标准版 **12 元/千次**（不传 `search_source` 默认标准版）；模型 token 另计；控制台 `开通管理 > 插件` 打开联网搜索开关；300 RPM；广州地域 | **B 类 server-side tool**：扩展 `openai-responses` 请求/响应层（tokenlink 实测即此形态） |
| **C. 腾讯云元宝搜索（WSA）** | 元宝搜索（Tencent Yuanbao Search, wsa） | 标准：`wsa.tencentcloudapi.com`（`Action=SearchPro`、`Version=2025-05-08`，POST `/`）；服务 API KEY：`https://api.wsa.cloud.tencent.com/SearchPro`；MCP：`https://api.wsa.cloud.tencent.com/Mcp` | `Query`（必填）、`Mode`（0/1/2，仅旗舰版）、`Site`（指定域名/`exclude:a|b` 最多 5 个）、`Cnt`（10/20/30/40/50）、`Industry`（gov/news/acad/finance，通用版不支持）、`Switch=open_summary`、`Freshness`（`dN`/`mN`/`yN`/`yyyy-mm-dd`/区间）、`Deeplinks`（旗舰版）、`NeedContent`（true 返回 content 全文/false 不返回） | `Response.Pages` 为 JSON 字符串数组，元素字段：`title`（结果标题）、`date`、`url`、`passage`（标准摘要）、`content`（动态/全文摘要）、`site`、`score`（0~1）、`authority_level`（0~5，仅旗舰版）、`pics`、`favicon`、`deeplinks`（旗舰版）；顶层 `Query`/`Version`（general/flagship）/`Msg`/`RequestId` | 标准方式：腾讯云 AK/SK 签名 + CAM；服务 API KEY：`Authorization: Bearer <服务 API Key>`（文档示例 env `TENCENTCLOUD_WSA_APIKEY`，部分文档称 `WSA_API_KEY`，**命名待统一**） | 官方计费页（更新 2026-12-03）：通用版 **4 元/千次**、旗舰版 **26 元/千次**，失败不计费，日结；活动免费额度 2,000 次/自然月/UIN（活动页/二手文章口径，**待核实**；另有 14/20/26、18/46/60/80 等口径出现在搜索摘要/二手文章，以官方计费页与控制台为准） | **A 类主动 API**：可实现 `WebSearchBackend.search`；`fetch` 无官方独立端点（可用 `NeedContent` 或通用抓取） |
| **D. 元宝联网问答 Agent** | 元宝联网问答 Agent（Tencent Yuanbao AI Search Agent） | `POST https://agentapi.tybas.cloud.tencentcs.com/openapi/v1/chat/completions`（OpenAI Chat 兼容结构） | `messages`（最后一条 user）、`stream`、`web_search_options:{"search_mode":"auto"|"force"}`、`citation:{"enabled":true}`、`thinking:{"type":"enabled"|"disabled"}`、`conversation_id`、`user` | `choices[0].message.content`（模型答案，引用为 `[citation:N]`）、`references[]`：`index`/`title`/`url`/`site_name`/`icon`/`snippet`；`timing.search_ms`；流式 `delta.references` | `Authorization: Bearer <API_KEY>` + `X-Agent-Id: <agentId>`（需先在控制台创建智能体） | 产品页/接口文档未列单价，**待核实**；lite 版；账号级限流 **3 QPS**，超限 429 | **不推荐**作为 `WebSearchBackend`（端到端答案而非纯搜索结果，需 agentId，有状态/限流） |

> 关键结论：**对 tokenlink（openai-responses）最直接对应的是形态 B 的 Responses API `web_search`**；形态 C 是唯一可做「模型无关主动 search」的独立 API；形态 D 是问答 Agent；形态 A 属于迁移下线的旧平台能力。

### 1.2 混元旧版 API「AI 搜索联网插件」细节（形态 A）

- 请求参数（官方 Apifox 文档《对话》）：
  - `EnableEnhancement`（Boolean）：功能增强（如搜索）开关；未传默认开启；`hunyuan-lite` 无该能力；关闭时直接由主模型回复。
  - `SearchInfo`（Boolean）：默认 `false`；为 `true` 且命中搜索时返回 `SearchInfo`。
  - `Citation`（Boolean）：搜索引文角标开关，需配合 `EnableEnhancement` 与 `SearchInfo`；默认关闭；开启后回答片段后加角标，对应 `SearchInfo` 列表中的链接。
  - `EnableSpeedSearch`（Boolean）：极速版搜索，默认关闭。
  - `EnableDeepSearch`（Boolean）：深度研究，命中时返回深度研究信息。
  - `ForceSearchEnhancement`（Boolean）：强制走 AI 搜索，结果为空时由大模型兜底。
  - `EnableMultimedia`（Boolean）：多媒体开关（白名单，`EnableEnhancement=true` 且 `EnableSpeedSearch=false`）。
- 返回结构：`SearchInfo` 为搜索结果信息；文档示例包含 `SearchResults[]`（`Index`、`Title`、`Url`），以及深度研究场景的 `Outline`、`Mindmap`（`ThumbUrl`/`Url`）、`RelevantEvents`、`RelevantEntities`、`Timeline`。完整 `SearchInfo` 子字段需回源 Apifox 结构页确认。
- 计费：该页面只写 `Usage` 按总 Token 数量计费，未单列搜索插件价格；具体价格需查混元购买指南（**待核实**；二手说法「混元未单独收费」不作为结论）。
- 迁移风险：官方《TokenHub 迁移指南》明确「原平台联网搜索能力将随平台一同下线。TokenHub 已上线全新的联网搜索能力，与原平台为不同产品，接口协议、使用方式和定价均有变化」；新接入不应依赖形态 A。
- 官方链接：
  - https://tengxunhunyuan.apifox.cn/6148232m0
  - https://cloud.tencent.com/document/product/1729/97731 （混元购买指南/计费，价格待核实）
  - https://cloud.tencent.com/document/product/1823/131382 （TokenHub 迁移指南）

### 1.3 TokenHub 联网搜索细节（形态 B，与 tokenlink 网关行为对应）

- 适用模型（官方矩阵）：`hy4`、`hy4-flash`、`hy3` 支持 Responses API 和 Chat API；DeepSeek/GLM/Kimi 等部分模型也可用。`hy4` / `hy4-flash` 是用户 tokenlink 配置的模型 ID。
- Base URL：`https://tokenhub.tencentmaas.com/v1`（官方文档示例）；Responses 端点 `/v1/responses`。
- 启用前提：需在 TokenHub 控制台 `开通管理 > 插件` 打开「联网搜索」开关（tokenlink 网关侧是否同样需要开通，**待用户在网关侧确认**）。
- Responses 请求：
  ```json
  {
    "model": "hy3",
    "input": "今天深圳天气怎么样？",
    "tools": [{
      "type": "web_search",
      "search_source": "lite",
      "search_context_size": "medium",
      "user_location": {
        "type": "approximate",
        "country": "CN",
        "region": "Guangdong",
        "city": "Shenzhen",
        "timezone": "Asia/Shanghai"
      }
    }],
    "reasoning": { "effort": "medium" }
  }
  ```
  参数：`type` 固定 `"web_search"`；`search_source` 可选 `lite`/`standard`（默认标准版）；`search_context_size` 可选 `low`/`medium`/`high`（默认 `medium`，控制每轮注入上下文体积，**不表示固定搜索次数/引用数**）；`user_location.type` 固定 `"approximate"`。
- Chat 请求：`web_search_options: { "enable": true, "search_source": "lite", "user_location": {...} }`，`enable` 必填固定 `true`。
- Message 请求：`tools: [{"type":"web_search_20250305","name":"web_search"}]`，`x-api-key` + `anthropic-version: 2023-06-01`；与 Responses 的 `web_search` **不可混用**。
- Responses 响应：
  - `output[]` 含 `web_search_call`（`status`、`action.type: "search"`、`action.query`）、`message`（`content[].annotations[]`：`type: "url_citation"`、`index`、`url`、`title`、`start_index`、`end_index`）、可选 `reasoning`。
  - 用量：`usage.tool_usage.web_search_call`（Chat 同名字段；Message 为 `usage.server_tool_use.web_search_requests`）。
  - 流式事件：`response.web_search_call.in_progress` / `searching` / `completed`、`response.reasoning_summary_text.delta`、`response.output_text.delta`、`response.completed`。
  - 错误/降级：搜索引擎超时 → 用已有知识回答且不含搜索结果；搜索结果为空 → 正常回答无引用；模型判断无需搜索 → 不返回 `web_search_call`。
- Chat 响应：`choices[0].message.search_results[]`（`index`/`url`/`name`/`snippet`/`site`）；注意 Chat 流式响应**不包含**独立搜索过程事件（客户端不可见）。
- 计费：7 元/千次（轻量版）/ 12 元/千次（标准版），按搜索次数计费；模型 token 另计；是否失败不计费、免费额度**待核实**（模型价格页未在联网搜索小节展开）。
- 限制：300 RPM；使用地域广州。
- 官方链接：
  - https://cloud.tencent.com/document/product/862/132358 （联网搜索）
  - https://cloud.tencent.com/document/product/1823/132358 （同文档另一入口）
  - https://cloud.tencent.com/document/product/862/130055 （模型价格：联网搜索轻量版 7 元/千次、标准版 12 元/千次）
  - https://cloud.tencent.com/document/product/1823/131382 （迁移指南：新旧对比与定价）
  - https://cloud.tencent.com/document/product/1823/130079 （语言模型调用概览/BaseURL）

### 1.4 腾讯云联网搜索（WSA / 元宝搜索）独立 API 细节（形态 C）

- 两种接入方式（官方《快速入门概述》/《AI 工具接入方式》）：
  - 方式一（腾讯云标准 AK/SK 签名）：域名 `wsa.tencentcloudapi.com`，`Action=SearchPro`，`Version=2025-05-08`，POST `/`；CAM 鉴权；无需 Region。
  - 方式二（服务 API KEY）：域名 `api.wsa.cloud.tencent.com`，`POST /SearchPro`，Header `Authorization: Bearer YOUR_API_KEY`；示例 env `TENCENTCLOUD_WSA_APIKEY`。
  - 另有 MCP：`POST https://api.wsa.cloud.tencent.com/Mcp`（Streamable HTTP，`tools/call` `name: "SearchPro"`；仅单次请求-响应，不支持 SSE；业务错误看 `isError` / `Response.Error`，HTTP 仍可能 200）。
- `SearchPro` 请求字段：见 1.1 表：`Query` 必填；`Mode`（0 公开网页/1 权威垂直/2 混合，仅旗舰版）；`Site`（指定域名或 `exclude:a|b` 最多 5 个）；`Cnt` 10/20/30/40/50；`Industry`（gov/news/acad/finance，通用版不支持）；`Switch=open_summary` 将 `passage` 升级为模型友好摘要；`Freshness`（`d1..d30`/`m1..m12`/`y1..y5`/`yyyy-mm-dd`/区间）；`Deeplinks`（旗舰版）；`NeedContent`（true 返回 content 全文；false 不返回；未传默认截断 content）。
- 响应：`Response.Pages` 为 `Array of String`，每个元素是一段 JSON 字符串（需二次 `JSON.parse`），字段 `title`/`date`/`url`/`passage`/`content`/`site`/`score`/`authority_level`（旗舰版）/`pics[]`/`favicon`/`deeplinks[]`（旗舰版）；`Query`、`Version`（`general`/`flagship`）、`Msg`、`RequestId`。错误码：`InternalError`、`InvalidParameter`、`RequestLimitExceeded`、`ResourceNotFound`（未开通）、`ResourceUnavailable`、`UnauthorizedOperation`。
- 计费：官方《计费概述》（更新 2026-12-03）写「服务版本分为通用版和旗舰版」，通用版 **4 元/千次**、旗舰版 **26 元/千次**，按调用次数计费、日结、调用失败不计费。**价格口径存在冲突**：搜索摘要/二手文章出现「极速版 14 / 标准版 20 / 旗舰版 26 元/千次」及「轻量版 18 / 标准版 46 / 尊享版 60 / 旗舰版 80 元/千次」，可能来自旧版/其他产品页或已调整，**接入前必须以腾讯云控制台与最新计费文档为准（待核实）**。活动免费额度（2,000 次/自然月/UIN，邀请码可至 6,000 次）见二手/活动页，**待核实**。
- 独立 fetch：官方文档未见「URL → Markdown/正文」的独立 REST API；`SearchPro` 的 `NeedContent` 可返回 `content` 全文（但文档同时写 `false: 不返回content`，语义与默认截断需实测），不等于通用网页抓取。**独立 fetch 端点：暂未发现 / 待核实**。
- 官方链接：
  - https://cloud.tencent.com/document/product/1806/121811 （SearchPro API）
  - https://cloud.tencent.com/document/product/1806/121798 （计费概述：通用版 4 元/千次、旗舰版 26 元/千次）
  - https://cloud.tencent.com/document/product/1806/140541 （AI 工具接入方式：API Key / MCP 示例）
  - https://cloud.tencent.com/document/api/876/130616 （快速入门概述：两种接入方式）
  - https://cloud.tencent.com/document/api/1806/121820 （公共错误码）

### 1.5 元宝联网问答 Agent 细节（形态 D）

- 端点：`POST https://agentapi.tybas.cloud.tencentcs.com/openapi/v1/chat/completions`
- 鉴权头：`Authorization: Bearer <API_KEY>`、`X-Agent-Id: <agentId>`（控制台先创建智能体）；`Content-Type: application/json`；最大请求体 1 MB；账号维度 3 QPS。
- 请求字段：`messages`（`role` user/assistant，仅文本，最后一条必须 user；多轮由调用方带历史，默认参考最近 10 轮）、`stream`、`stream_options.include_usage`、`web_search_options.search_mode`（`auto` 默认 / `force`）、`citation.enabled`（默认关闭）、`thinking.type`（`enabled`/`disabled`）、`user`、`conversation_id`。
- 响应（非流式 `chat.completion`）：`choices[0].message.content` 正文含 `[citation:N]`；`choices[0].message.references[]`：`index`/`title`/`url`/`site_name`/`icon`/`snippet`；`timing`（`search_ms`/`first_token_ms`/`first_content_ms`/`total_ms`）；可选 `reasoning_content`/`usage`。流式 `delta.references` 增量；结束 `data: [DONE]`；错误帧带 `error`/`traceID`。
- 定位：**端到端问答**（检索 + 混元推理总结），不是可挂给任意模型的搜索工具；`search_mode=force` 可强制联网，但仍返回模型答案而非纯结果列表。
- 计费：官方接口/产品文档未列单价（lite 版），**待核实**；需控制台开通服务并创建智能体。
- 官方链接：
  - https://cloud.tencent.com/document/product/1849/142342 （接口文档）
  - https://cloud.tencent.com/document/product/236/142336 （产品简介）

---

## 2. tokenlink 网关侧现状（`https://tokenlink.woa.com/openapi/v1`，openai-responses）

### 2.1 本地配置与环境检查（不记录任何密钥）

- 本机 `~/.nexora/config.jsonc` 中 `providers.tokenlink` 配置（仅结构，无密钥值）：
  - `kind: "openai-responses"`
  - `baseUrl: "https://tokenlink.woa.com/openapi/v1"`
  - `credential: { "env": "TOKENLINK_API_KEY" }`
  - `models: [{ id: "hy4", contextWindowTokens: 1048576, maxOutputTokens: 65536 }, { id: "hy4-flash", ... }]`
- 环境变量 `TOKENLINK_API_KEY`：**已设置（SET）**；未打印、未写入任何文件/日志。
- 仓库内线索：`packages/nexora/test/cli/provider-runtime.test.ts` 有 tokenlink fixture（`baseUrl`、`credential.env: "TOKENLINK_API_KEY"`、`models: [{ id: "hy4" }]`），仅测试用，不含真实网关文档；`docs/USER_GUIDE.md` 只有配置示例；仓库无 tokenlink 协议文档。

### 2.2 最小化只读探测结果（2026-12-22，实测）

| 探测 | 请求 | 结果 | 解读 |
|---|---|---|---|
| 模型列表 | `GET /models` | **HTTP 200**；返回 `hy4`、`hy4-flash`，`owned_by: "TokenLink"`，`context_length: 1048576`、`max_output_tokens: 65536`、`reasoning` 默认 `high`（hy4）/`no_think`（hy4-flash）；`supported_parameters: ["tools","tool_choice","response_format","structured_outputs","reasoning","temperature","max_tokens"]` | 网关可用、凭据有效；未显式暴露搜索能力字段 |
| 未知工具类型 | `POST /responses`，`tools:[{"type":"bogus_tool_type"}]`，`max_output_tokens:8` | **HTTP 200**，正常返回文本，`tools` 原样回显 | 网关对 tools 宽松透传/忽略未知类型；**不能以 200/回显判断工具被支持** |
| 声明 `web_search` 但不要求搜索 | `POST /responses`，`tools:[{"type":"web_search"}]`，`max_output_tokens:16` | **HTTP 200**，`tools:[{"type":"web_search"}]` 回显；模型未调用搜索，`usage` 无 `web_search_call` | 网关接受 `web_search` 声明 |
| 触发搜索（天气） | `POST /responses`，`tools:[{"type":"web_search"}]`，`reasoning.effort:"no_think"` | **HTTP 200**；`output[0]` 为 `{"type":"web_search_call","id":"ws_...","status":"completed","action":{"type":"search","query":"上海天气今天 2026年12月22日","queries":[...]}}`；随后 `message` 使用实时天气回答；`usage.tool_usage.web_search_call: 1` | **已确认 tokenlink 透传并执行 server-side 联网搜索**（与 TokenHub Responses 行为一致） |
| 触发搜索并看来源 | `POST /responses` + `tools:[{"type":"web_search","search_context_size":"low"}]` | **HTTP 200**；`web_search_call` 正常；`message.content[0]` **没有 `annotations` 字段**，模型在正文 Markdown 中写了来源链接；响应中 `tools` 回显为 `[{"type":"web_search"}]` | 搜索可用；但**非流式未返回结构化 `url_citation`**；`search_context_size` 是否生效**待核实** |
| 流式（未触发搜索） | `POST /responses`，`stream:true`，`tools:[{"type":"web_search"}]` | HTTP 200；SSE 事件为 `response.created` / `in_progress` / `output_item.added` / `content_part.added` / `output_text.delta` / `output_text.done` / `content_part.done` / `output_item.done` / `response.completed`；本次未触发搜索 | 标准 Responses SSE 事件可用；**触发搜索时的流式事件（是否含 `response.web_search_call.*`、`annotations`）待核实** |

- **探测成本说明**：共发起 5 次极小请求（1 次 GET `/models` + 4 次 POST `/responses`），其中 2 次实际触发 `web_search_call`（每次 `web_search_call=1`，`max_output_tokens` 80/160，`reasoning.effort: "no_think"`）。按 TokenHub 标准版 12 元/千次估算搜索费约 0.024 元，token 量很小；未造成大量费用。
- **未验证项**：tokenlink 是否支持 Chat Completions `/v1/chat/completions` 的 `web_search_options`；`search_source: "lite"|"standard"` 是否透传/计费分档；`user_location` / `search_context_size` 是否真正生效；流式 citations；`store`/`previous_response_id` 等其它 Responses 字段。均列为**待核实**。
- **结论**：**tokenlink 现状 = 已确认（Responses API 支持 server-side `web_search`，返回 `web_search_call` 与 `usage.tool_usage.web_search_call`）；结构化 citations（`annotations`/`url_citation`）当前非流式未观察到，待核实；独立 search/fetch REST API 未见证据（网关文档未公开，待核实）。**

### 2.3 验证方法（供用户/网关侧复核）

1. **确认 tokenlink 是否映射 TokenHub 的 `web_search`**：
   ```bash
   # 只读：模型列表（不消耗搜索）
   curl -sS -H "Authorization: Bearer $TOKENLINK_API_KEY" \
     https://tokenlink.woa.com/openapi/v1/models
   ```
2. **确认搜索被真实执行（看 `web_search_call`，不要只看 HTTP 200）**：
   ```bash
   curl -sS -X POST https://tokenlink.woa.com/openapi/v1/responses \
     -H "Authorization: Bearer $TOKENLINK_API_KEY" \
     -H "Content-Type: application/json" \
     -d '{
       "model": "hy4-flash",
       "input": "请联网搜索今天上海的天气并简短回答",
       "reasoning": {"effort": "no_think"},
       "max_output_tokens": 128,
       "tools": [{"type": "web_search"}]
     }'
   ```
   判定：`output` 中存在 `type: "web_search_call"` 且 `status: "completed"`；`usage.tool_usage.web_search_call >= 1`。若 `tools` 被静默忽略，通常不会有 `web_search_call`（或报未知字段错误，视网关实现）。
3. **确认 citations/annotations 是否可用**：加 `"stream": true` 重跑并将请求改为需要引用多来源的问题，检查 SSE 中是否出现 `response.output_text.annotation.added` / `response.output_item.done` 中 `content[].annotations`（`url_citation`）；若仍为空，则 tokenlink 不透传结构化引用，只能从正文链接/模型输出提取。
4. **确认参数透传**：对比 `{"type":"web_search","search_source":"lite"}` 与不传时的响应回显/用量/账单；对比 `search_context_size:"low"` 与 `"high"` 的 input_tokens 与搜索结果注入量。若响应中 `tools` 被规范化回 `[{"type":"web_search"}]`，可能是网关剥离扩展字段（实测已观察到回显被规范化）。
5. **确认错误语义**：传入非法参数/未开通搜索的模型，记录 HTTP 状态码与 `error.code`；网关对未知工具返回 200 的宽松行为需在接入层显式以输出结构判错。
6. 注意：所有探测仅使用小型请求、控制 `max_output_tokens` 与 `reasoning.effort: "no_think"`，避免触发多次搜索；不要打印或落盘密钥。

---

## 3. 接入 nexora 的方案建议（实现层清单，不改代码）

### 3.1 现有代码约束（只读对照）

- 端口 `WebSearchBackend`（`packages/nexora/src/ports/web-search.ts:65`）：`available` + `search(query, { count }, signal)` + `fetch(url, signal)`；错误码固定（`web_search_*`）。只面向「主动 API」，**不承载 server-side tool**。
- 现有 `DeepSeekWebSearchBackend`（`packages/nexora/src/adapters/web/deepseek-web-search.ts:41`）：`POST /v1/tools/search` + `/v1/tools/fetch`，复用 `DEEPSEEK_API_KEY`。
- 路由写死：`packages/nexora/src/cli/provider-runtime.ts:254-270`，仅 `effective.model?.provider === "deepseek"` 可用，其余报 `web_search_unavailable_for_provider`；`resolveWebSearch` 尚未形成独立路由表（ADR-0058 验证章节亦写明）。
- provider kind 仅三种：`openai-responses` / `openai-chat` / `anthropic-messages`（`packages/nexora/src/application/model/provider-registry.ts:11`）；tokenlink 使用 `openai-responses`。
- `openai-responses` 请求构造：`buildOpenAiResponsesBody`（`packages/nexora/src/adapters/model/openai-responses-request.ts:42`）只从 `snapshot.tools.visibleSpecs` 构造 function tools（`:46`、`:254`），无 hosted/server tool 声明通道；请求参数白名单 `parameterKeys` 也不含 web search 开关。
- `openai-responses` 响应解析：`packages/nexora/src/adapters/model/openai-responses-model-provider.ts:160-221` 只识别 `function_call`/`reasoning`，`response.output_text.annotation.added` 被显式忽略（`:173`）；没有 `web_search_call` 事件/`usage.tool_usage` 的处理。

### 3.2 方案 A：tokenlink server-side `web_search`（推荐用于「tokenlink provider 下开箱即用」）

形态 B（server-side tool），复用 `openai-responses` 请求/响应层。实现清单：

1. **能力/路由声明**
   - 在 provider/model 配置或 capability 中增加「hosted web search」声明（如 `providers.tokenlink.webSearch: { mode: "server", tool: "web_search", searchSource?: "lite"|"standard", searchContextSize?: ... }`），由 `resolveWebSearch` 按 provider 查表决定走 server-side / 主动 API / 兜底；替换 `provider-runtime.ts:254-270` 的 `deepseek` 硬编码。
   - 保持 `--allow-web-search` / 用户配置 `allowWebSearch: true` 作为出站开关；项目配置不可开启（与 ADR-0058 安全设计一致）。
   - `available` 判断凭据环境变量是否设置（不读取/记录值）。
2. **请求层**（扩展 `openai-responses-request.ts`）
   - `buildOpenAiResponsesBody`：在开关启用且当前 provider 支持时，把 `{ "type": "web_search", ...可选项 }` 追加进 `body.tools`（与 function tools 共存；注意 tokenlink 实测回显会剥离 `search_source`/`search_context_size`，接入前确认透传）。
   - 不通过 nexora `ToolRegistry` 暴露/执行该工具（服务端执行，不产生本地 `tool_call`）；`parallel_tool_calls` / `tool_choice` 对 hosted tool 的语义需确认（TokenHub 文档未提供 `web_search` 的 `tool_choice` 强制方式）。
   - `store` / 多轮：确认是否需回传 `web_search_call` / `reasoning` item 以保持上下文（当前 `store:false`；tokenlink 实测单轮可用）。
3. **响应/流式层**（扩展 `openai-responses-model-provider.ts`）
   - 识别 `output_item.added/done` 中 `type: "web_search_call"`（可映射为不可执行的内部/来源事件，或仅用于计数/展示，**不要**当本地工具调用派发）。
   - 解析 `response.output_text.annotation.added` 与 `message.content[].annotations[]`（`url_citation`），投影为来源引用（若 tokenlink 确实不返回 annotations，则需降级：从正文链接/提示词约束提取，并在工具结果/UI 标注「引用来源可能不完整」）。
   - 解析 `usage.tool_usage.web_search_call` 作为搜索调用计数（模型 token 已有的 usage 解析需保留并扩展）。
   - 流式需处理 `response.web_search_call.in_progress/searching/completed`（若 tokenlink 流式透传；**待核实**）。
4. **预算与安全**
   - server-side 搜索次数由模型自主决定，不能只用本地 `WebSearchBudget`（目前 maxSearch 5 / maxFetch 10）拦截；需基于响应 `usage.tool_usage.web_search_call` 统计 + 请求参数/开关限制（TokenHub 文档无 `max_uses` 类参数，`search_context_size` 也不等于次数上限），并考虑请求级/会话级上限、模型选择较小 `search_source`（lite）以控成本。
   - 网页内容由服务端注入模型上下文，**不经过 nexora 的 `bounded-fetch`/内容截断/URL 约束**；需在响应文本/引用展示层做来源标注 `[source: url]`、大小上限/截断展示、redaction（不把含网页内容的响应写入日志/遥测/公开 JSONL），并确认 prompt injection 风险（检索内容作为不可信上下文）。
   - `web_fetch` 仍无 server-side 对等能力：保留 nexora 本地 `web_fetch`（通用抓取/DeepSeek 后端）或明确能力降级；不要在未实现前静默宣称 `fetch` 可用。
5. **测试**
   - contract tests：mock Responses SSE/JSON 覆盖 `web_search_call`、annotations、`usage.tool_usage.web_search_call`、未触发搜索、超时/空结果降级；不真联网。
   - 路由测试：`tokenlink` + `--allow-web-search` 走 server-side 配置；关闭开关时不注入 tool；其他 provider 行为回归。
6. **风险/前置确认**
   - tokenlink 非流式未返回 `annotations`（实测）；需先确认流式/参数是否可拿到结构化 citations，否则来源标注只能降级。
   - tokenlink 对 `tools` 宽松校验（未知类型 200 忽略），接入层需以输出结构（`web_search_call`/内容）判真，不宜仅依赖网关报错。
   - 网关是否已为用户开通联网搜索插件、是否按 7/12 元/千次计费、是否有免费额度 **待网关侧确认**。
   - 改动量：中等（集中在 `openai-responses` 适配器 + 路由 + 安全/预算 + 测试；无需新 provider kind）。

### 3.3 方案 B：接入 WSA 元宝搜索 SearchPro 作为独立 `WebSearchBackend`（推荐用于「模型无关/结构化结果」）

形态 C（主动 API）。实现清单：

1. **新增后端适配器**（如 `packages/nexora/src/adapters/web/wsa-web-search.ts`）
   - `implements WebSearchBackend`；`available` 由凭据状态决定。
   - `search(query, { count }, signal)`：`POST https://api.wsa.cloud.tencent.com/SearchPro`（或标准 AK/SK 签名端点），`Authorization: Bearer <服务 API Key>`；请求 `{ Query: query, Cnt: 映射 count 到 10/20/30/40/50, Switch: "open_summary"?, NeedContent: "true"|"false"? }`（`NeedContent` 类型文档标 Boolean，字段大小写需按官方示例/实测确认）。
   - **注意响应 HTTP 200 仍可能业务失败**：必须检查 `Response.Error`（如 `UnauthorizedOperation`/`ResourceNotFound`）与 `Pages`；`Pages` 是字符串数组需逐个 `JSON.parse`；字段映射：`title`→`title`、`url`→`url`、`passage`/`content`→`snippet`/`summary`、`site`→`siteName`、`date`→`date`、`score`→可映射/丢弃（`authority` 为 0~5 的 `authority_level`，仅旗舰版，注意与 DeepSeek authority 语义/范围差异）。
   - 复用 `boundedFetch`（redirect error、credentials omit、超时）与 UTF-8 截断 `maxContentBytes`/`maxTextBytes`；映射错误到固定 `WebSearchBackendErrorCode`。
   - `fetch(url, signal)`：官方无独立 URL→Markdown API。可选：a) 用现有 `boundedFetch` 通用 HTTP 抓取+HTML 清理（需评估依赖/安全性）；b) 若确认 `NeedContent:true` 的 `content` 可作为正文，则仅能随 search 返回，无法对任意 URL fetch；c) 扩展 `WebSearchBackend` 能力声明允许 `fetch` 不可用并降级报错/走通用兜底（改动更大，需单独设计）。**需先验证 `NeedContent` 语义，当前标记待核实。**
2. **凭据与配置**
   - 独立凭据：服务 API KEY（`TENCENTCLOUD_WSA_APIKEY` 或配置自定义 env，如 `WSA_API_KEY`；文档环境变量命名不统一，需在 nexora 配置层约定并文档化）或腾讯云 AK/SK 签名（需新增签名实现，改动更大）。
   - 不与 `TOKENLINK_API_KEY` 共用；在用户配置中独立声明。
3. **路由**
   - 把 `provider-runtime.ts:254-270` 的硬编码改为 `resolveWebSearch(provider, config)` 查表：`deepseek` → DeepSeek 主动 API；`wsa`/`webSearch.backend: "wsa"` → WSA 后端；`tokenlink` → 方案 A server-side（或显式回退兜底）；其余报 `web_search_unavailable_for_provider`。
   - 保留每轮 search/fetch 预算（`WebSearchBudget`）与 `--allow-web-search` 开关。
4. **测试与安全**
   - contract tests：mock `Pages` 字符串数组、`Response.Error` + HTTP 200、空结果、`Cnt` 映射、截断上限、`NeedContent` 行为；URL 约束与 redaction 继承现有工具层。
   - 来源标注沿用 `[source: url]`；`authority_level` 仅旗舰版可能缺失，类型需可选。
5. **风险/前置确认**
   - 价格口径冲突（官方计费页 4/26 元/千次 vs 二手/旧版 14/20/26、18/46/60/80）——**接入前确认控制台账单**；免费额度活动规则待核实。
   - 无独立 fetch；`Pages` 是 JSON-in-string；部分字段（`Mode`/`Industry`/`Deeplinks`/`authority_level`）受版本（通用版 vs 旗舰版）限制；服务 API KEY 与 AK/SK 两种鉴权需选型。
   - 改动量：中高（新适配器 + 新凭据 + `fetch` 缺口/接口能力声明 + 路由表重构 + 测试）。

### 3.4 方案 C（不推荐）与方案 D（不推荐）

- **元宝联网问答 Agent**：端到端答案 + `references`，需 `agentId`，3 QPS，计费未公开；不适合作为 `WebSearchBackend.search`（返回模型生成答案而非搜索结果列表），也不适合作为可挂工具。仅在需要「直接拿带引用答案」的独立产品能力时单列评估。
- **混元旧版 `EnableEnhancement`/`SearchInfo`**：旧平台迁移下线（官方迁移指南），协议与 nexora 三种 kind 都不匹配；不建议新接入。
- **关于 `WebSearchBackend` 抽象扩展**：若同时要支持 server-side 形态，建议按 ADR-0058 的「统一 hosted tool 投影 + 客户端工具并存」思路设计，而不是强行把 server-side 塞进 `WebSearchBackend` 的 `search/fetch` 语义。

### 3.5 成本 / 凭据 / 改动量对比与推荐顺序

| 方案 | 形态 | 凭据 | 成本 | 改动量 | 推荐 |
|---|---|---|---|---|---|
| A. tokenlink server-side `web_search` | Server-side tool（Responses） | 复用 `TOKENLINK_API_KEY`（零新增注册） | 按搜索次数据 TokenHub 口径 7/12 元/千次 + 模型 token；需网关确认 | 中（`openai-responses` 请求/响应 + 路由/预算/安全/测试） | **P0（tokenlink 用户首选）**，前提是接受 citations 可能缺失并按输出判真 |
| B. WSA 元宝搜索 SearchPro | 主动 API（仅 search；fetch 缺） | 新增独立服务 API Key 或腾讯云 AK/SK | 官方页 4/26 元/千次（口径待核实）；有活动免费额度待核实 | 中高（新 backend + 凭据 + 路由表 + fetch 策略） | **P1（模型无关/结构化结果场景）** |
| C. 元宝联网问答 Agent | 端到端问答 Agent | 新 API Key + `X-Agent-Id`（需建智能体） | 未公开（待核实）；3 QPS | 高且不匹配现有工具语义 | 不推荐（仅作独立问答能力评估） |
| D. 混元旧版搜索插件 | 旧 Chat 请求内开关 | 腾讯云签名 | 未单列；旧平台下线 | 不兼容现有 kind | 不推荐 |

**推荐顺序**：A → B → （C/D 不纳入本轮）。

---

## 4. 待核实清单（接入前必须回源/实测确认）

- [ ] **tokenlink 是否透传 TokenHub 的 `web_search` 扩展参数**：`search_source`（lite/standard）与 `search_context_size` 是否真正生效及如何计费（实测响应回显被规范化为 `[{"type":"web_search"}]`）。
- [ ] **tokenlink 是否返回结构化 citations**：非流式实测无 `annotations`；需验证流式（`response.output_text.annotation.added` / `output_item.done` 的 `annotations[]`）及不同模型（`hy4` vs `hy4-flash`）行为。
- [ ] **tokenlink 流式搜索事件**：触发搜索时是否透传 `response.web_search_call.in_progress/searching/completed`；本地 `openai-responses` 现有解析器尚未处理这些事件。
- [ ] **tokenlink 开通/计费归属**：`hy4`/`hy4-flash` 是否默认开启联网搜索插件、是否按 TokenHub 7/12 元/千次计费、是否有免费额度、限额是否同样 300 RPM / 广州。
- [ ] **tokenlink 是否提供独立 search/fetch REST API 或其他协议入口**（如 `/v1/chat/completions` 的 `web_search_options`），网关文档未公开，需网关侧确认。
- [ ] **WSA SearchPro 价格口径**：官方计费页（通用版 4 元/千次、旗舰版 26 元/千次）与检索结果/二手文章（14/20/26、18/46/60/80）不一致；活动免费额度（2,000 次/自然月/UIN、邀请码 6,000 次）需以控制台/活动页为准。
- [ ] **WSA `NeedContent` 语义与 fetch 缺口**：`NeedContent: true` 返回的 `content` 是否完整全文/是否可直接作 Markdown 正文；是否存在未公开的独立正文抓取 API（当前官方文档未见）。
- [ ] **WSA 凭据命名统一**：`TENCENTCLOUD_WSA_APIKEY`（MCP 示例）vs `WSA_API_KEY`（搜索工具示例）；nexora 配置需明确约定。
- [ ] **元宝联网问答 Agent 计费**：官方文档未列单价，需控制台/商务确认。
- [ ] **混元旧版搜索插件计费**：官方对话页未单列搜索价格；且随旧平台下线，新接入不再推荐。
- [ ] **tokenlink 网关对未知 tools 的宽松处理**：实现校验必须以输出为准，避免「HTTP 200 = 搜索成功」误判（实测未知类型返回 200 并忽略）。

---

## 5. 官方文档链接索引（本次核对使用）

- TokenHub 联网搜索：https://cloud.tencent.com/document/product/862/132358 （及 https://cloud.tencent.com/document/product/1823/132358 ）
- TokenHub 模型价格（联网搜索轻量版 7 元/千次、标准版 12 元/千次）：https://cloud.tencent.com/document/product/862/130055 （及 https://cloud.tencent.com/document/product/1823/130055 ）
- TokenHub 迁移指南（新旧平台对比、旧联网搜索下线）：https://cloud.tencent.com/document/product/1823/131382
- TokenHub 语言模型调用概览（BaseURL）：https://cloud.tencent.com/document/product/1823/130079
- TokenHub DeepSeek 调用指南（原厂联网搜索说明）：https://cloud.tencent.com/document/product/1823/132248
- 腾讯混元 API 对话（EnableEnhancement/SearchInfo/Citation 等）：https://tengxunhunyuan.apifox.cn/6148232m0
- 腾讯混元购买指南/计费：https://cloud.tencent.com/document/product/1729/97731
- 元宝搜索 SearchPro API：https://cloud.tencent.com/document/product/1806/121811
- 元宝搜索计费概述：https://cloud.tencent.com/document/product/1806/121798
- 元宝搜索 AI 工具接入方式（API Key / MCP 示例）：https://cloud.tencent.com/document/product/1806/140541
- 元宝搜索快速入门概述（两种接入方式）：https://cloud.tencent.com/document/api/876/130616
- 元宝搜索公共错误码：https://cloud.tencent.com/document/api/1806/121820
- 元宝联网问答 Agent 接口文档：https://cloud.tencent.com/document/product/1849/142342
- 元宝联网问答 Agent 产品简介：https://cloud.tencent.com/document/product/236/142336
