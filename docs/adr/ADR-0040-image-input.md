# ADR-0040：图片输入

## 状态

Accepted

阶段 6 在本地 macOS 验收（类型检查、完整普通 Vitest、空缓存离线 pack/install）与 loopback 契约测试通过后接受；不据此宣称跨平台或 live API 验收完成。

## 实施状态

已实现领域与请求层：`domain/image-input.ts`（metadata、limits、canonical 校验）、`application/agent/image-input.ts`（不透明结构检查与 bytes 复制）、`AgentClient.runTurn(..., { images })`（异步准备前拥有 bytes）、artifact 优先提交与 manifest v2 升级、`ContextManager` 发送前复核、OpenAI 有序 inline `input_image`（固定 `detail: low`）。

已实现三个产品入口：`nexora exec --image <path>`（仅 OpenAI）、app-server `turn/start` 的 `images: [{ dataBase64 }]`、TUI `/attach` 与 `/detach`。三者共用 `adapters/images/node-image-file-reader.ts` 的有界读取或协议侧的 canonical base64 校验，并在创建 storage/Turn 之前完成结构校验。

生命周期：GC 与 export 从用户消息与 steer 提取图片引用；GC 在 Thread ownership 内扫描 orphan；export 只读取 manifested durable prefix，不回写 manifest。

## 背景

模型图片能力的可用性取决于四件互相独立的事：请求能否携带图片、日志与公开投影能否不泄露图片、存储能否在不把 base64 写进事实源的前提下恢复会话、历史图片预算能否与文本预算共存。任何一项缺失都会退化成"能发一次，但会话不可恢复"或"恢复时把图片写进 journal"。

同时图片是唯一会在单条记录里携带大块二进制的内容类型。它的预算、校验与错误语义不能靠调用方自觉，必须由领域常量与适配器共同强制。

## 决策

### 只保存引用，不保存 base64

canonical `user_message` 记录 mediaType、宽高、`detail` 与 artifact reference；base64 只存在于一次请求的内存中。artifact 在 append 引用记录之前提交，journal 的引用因此不会指向不存在的文件。

segmented journal 会在第一条含图片的记录 append 前 durable 升级到 manifest v2；legacy JSONL 直接拒绝图片字段（包括空数组），不做隐式降级。

### 入口只提交 bytes

`runTurn` 的入参是 `{ content }`，metadata 由 client 自己从同一份 bytes 推导。调用方无法声明与实际内容不符的 mediaType、宽高或 `detail`。

### 硬上限集中在领域常量

4 张、单张 512 KiB、合计 1 MiB raw、编码后 1,398,112 字节、单边 8192、总像素 16,000,000、结构条目 4096。超限一律 `image_*` 固定错误；不截断、不缩图、不改格式。

### 只接受静态 PNG/JPEG/WebP，且不解码像素

结构检查按格式解析 chunk/段/marker 顺序与 CRC，拒绝动画与不支持变体。它不声称验证像素安全：解码、模糊测试与恶意图片防护不在本决策范围内，必须在文档与 UI 里保持诚实。

### 发送前复核，而不是信任存储元数据

`ContextManager` 在每次请求前按 artifact size/hash/结构重新校验。存储被外部修改或损坏时请求失败，而不是带着旧元数据发送。

### 超限复用既有 compaction

历史图片数量或字节超限时走 durable compaction，保留当前 Turn 的图片与 call/output 配对，checkpoint 窗口与滚动摘要跨 sampling/Turn/reopen 延续。没有 summarizer 时退化为 head-drop，不生成"视觉摘要"——那会引入第二套不可验证的模型输出。

### 三个入口各自的传输形态

- CLI 使用显式路径：描述符 fstat 判定 regular file、按固定 size 读取、检测读取期间增长，任何失败都是 exit 2，且不创建 storage。
- app-server 使用 inline canonical base64：严格字符集与长度校验；NDJSON 单行上限提升到 2 MiB 以容纳完整图片预算；结构失败返回 `invalid_params`，模型无能力返回 `image_input_not_supported`。
- TUI 使用 `/attach <path>`：attach 时立即读取并校验，失败只更新 notice 并保留原集合；submit 后清空；只显示 basename 与数量。

三者都允许"空 prompt + 图片"的 Turn，也都在模型无图片能力时拒绝，而不是忽略图片。

## 替代方案

### 把 base64 写进 journal

未采用。事实源会随图片线性膨胀，公开 JSONL、日志与 doctor 都得多一层脱敏，且恢复时仍需重新校验字节。

### 用文件路径代替 artifact reference

未采用。路径在 GC、export 与跨机器恢复时都不可靠；引用必须绑定内容 hash。

### app-server 接受路径而不是 inline base64

未采用。协议客户端不一定能看到服务端文件系统，而按路径读取会把"读取任意本地文件"变成协议能力。inline 化后服务端只接触已经声明为图片的 bytes，并受固定上限约束。

### 在请求前做压缩或缩放

未采用。压缩会改变用户提供的内容，并且需要图像处理依赖，与零运行依赖约束冲突。超限一律拒绝。

### 允许视觉摘要

未采用。它会让上下文预算取决于第二次模型调用的输出，无法与现有 compaction 的确定性对账。

## 后果

- 单轮最多发送 1 MiB 图片；超过必须由用户自行裁剪或拆分。
- 结构检查不解码像素，恶意构造但结构合法的图片仍会到达模型服务。
- app-server 单行上限提高到 2 MiB，读取缓冲随之增加；这是协议层的固定成本。
- 图片只能进入支持图片的模型与 segmented 存储；legacy Thread 需要显式迁移或新建。
- 若未来支持 GIF/AVIF 或 provider 侧 detail 变体，需要新增结构检查与预算，而不是复用 low。

## 验证

1. `test/adapters/images/node-image-file-reader.test.ts`：抓取顺序、绝对/相对路径、空文件、目录、单张与合计超限、数量超限、非法路径；错误信息不含路径。
2. `test/application/agent/image-input.test.ts`、`test/domain/image-input.test.ts`：三种格式的结构接受与拒绝、动画拒绝、metadata/引用 canonical 校验。
3. `test/application/actor/thread-actor-compaction.test.ts`、`test/application/agent/context-compaction.test.ts`：图片预算触发 durable compaction，保留当前图片与 call/output 配对。
4. `test/cli/image-exec.test.ts`：loopback SSE 下 `--image` 的有序 inline 请求、空 prompt、JSONL、缺文件/非图片/超量/非 OpenAI/`--fake` 的零出站与零存储。
5. `test/app-server/image-turn.test.ts`：inline base64 接受、超过原 1 MiB 行上限的完整预算、非 canonical base64、非图片字节、超量、无图片能力模型。
6. `test/tui/session.test.ts`、`test/tui/app.test.tsx`：attach/detach、submit 前转发与清空、不可读路径保留原集合、`/attach` 路由与渲染。
7. `test/adapters/persistence/*`、`test/application/maintenance/thread-gc.test.ts`：manifest v2 升级、legacy 拒绝、GC/export 不泄露 bytes/path/hash。

## 复审条件

- 需要动图、AVIF/HEIC 或 provider 侧 detail 变体。
- 单张或单轮预算需要提高，或出现需要压缩/缩放的真实需求。
- 协议层需要流式上传图片（当前是单条 JSON 行）。
- artifact 存储或 GC 语义变化，导致引用与内容不再一一对应。
- 出现必须解码像素才能满足的安全要求。
