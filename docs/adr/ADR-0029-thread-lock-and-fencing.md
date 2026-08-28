# ADR-0029：Thread Exclusive Lock 与 Fencing

## 状态

Accepted

GitHub Actions runs `33180866893` 和 `33183557946` 已在六格矩阵通过 process-crash 级原子 acquisition、generation、活 owner repair 拒绝、manual repair 与 sticky failure。Windows 不支持当前目录 sync 原语，因此 OS-crash 后的 generation/lock metadata 不获 durable 资格；ADR-0031 已规定在相应证据前全部真实副作用 fail closed。自动 stale takeover 明确不属于首版能力。

## 背景

同一 Thread 同时出现两个 writer 会破坏 journal sequence、barrier、artifact reference 和副作用恢复。PID、heartbeat 或 lock 文件年龄都不能证明暂停的旧进程已经死亡；旧 owner 恢复后可能继续写入。

纯 Node 没有稳定、跨平台的 writer-lifetime advisory lock。阶段 0 因此需要判断是否可以采用更保守的“遗留锁 fail closed + 人工 repair”方案。

证据见 [Thread Lock 与 Fencing Spike](../spikes/thread-lock-fencing.md)。

## 决策

首版采用以下最小策略：

1. 以 Thread 目录内固定 lock directory 的原子非递归 `mkdir` 作为 create-if-absent acquisition；
2. 保存随机 owner token、PID、acquiredAt 和单调 fencing generation；
3. generation 独立 durable 保存，repair 后下一 owner 必须递增；
4. Thread actor/worker 串行执行 append、barrier 和 publication，操作前校验 owner token 与 generation；
5. 不实现 heartbeat 驱动的自动 stale takeover；heartbeat 只能诊断；
6. owner crash 后 lock 遗留，所有新 writer fail closed；
7. 人工 repair 必须确认 recorded owner PID 不再存活，保留原 lock evidence，再允许新 acquisition；
8. owner metadata 尚未产生的 incomplete acquisition 也保持 fail closed，只能通过显式“确认不存在 writer + 操作原因”的 repair；
9. ownership/generation 变化后，旧 writer进入粘滞 terminal failure，后续 acknowledgment 全部失败。

该策略的 mutation critical section依赖“不允许 repair 穿过可能存活的 owner”和 actor 内串行命令，而不是 OS advisory lock。它不抵御同一用户恶意删除 lock path；该对手不在首版 Threat Model 范围。无法判断 owner 是否停止时必须继续 fail closed。

## 替代方案

### Heartbeat 超时后自动删除 lock

未采用。暂停、休眠、debugger、系统负载或网络文件系统延迟都会产生错误 stale 判定，形成双 writer。

### 只使用 PID

未采用。PID 可复用，也无法构成 fencing。PID 只用于保守拒绝仍然存活的 recorded owner。

### 立即引入 native advisory lock

暂不采用。需要额外 native 分发、Node ABI 和三平台语义验证。若未来需要自动 takeover、恶意同用户边界或更强 writer-lifetime 保证，必须复审并引入该能力。

### 无 lock，仅依赖 SQLite transaction

未采用。SQLite 不是事实源，不能保护 journal、manifest、artifact 和副作用 barrier。

## 后果

- 不会因错误 stale 判定形成双 writer；
- crash 后需要人工 repair，可用性低于自动恢复；
- incomplete acquisition 仍可保留证据并显式恢复；
- 同用户恶意 path mutation 仍是已披露残余风险；
- production 需要 doctor/repair UX、完整性扫描和安全目录权限。

## 验证

### 阶段 0 决策门槛（已满足）

六格矩阵已证明：

1. 并发 acquisition 恰好一个成功；
2. owner 存活时 contender 和 repair 都失败；
3. owner crash 后 contender 继续失败；
4. 确认 owner 停止后，repair 保留 evidence，generation 单调推进；
5. stale token/generation 不能 append/barrier；
6. ownership failure 为粘滞 terminal failure；
7. generation 写入前后的 incomplete acquisition 都不能自动清理，只能显式 repair。

### 阶段 3/4 实现门槛

- 接入真实 actor、journal writer、manifest publication 和 artifact reference；
- 验证 stale owner 不能 publication，takeover 不穿过 mutation critical section；
- 实际 state path 的网络/未知文件系统 capability 不被自动列为支持；
- Windows 等目录 sync unsupported 组合继续受 ADR-0031 全局副作用 fail-closed 约束。

Accepted 表示 fail-closed lock/fencing 策略已确定，不表示 production publication 已实现。

## 复审条件

- 产品需要自动 stale takeover；
- Threat Model 开始防御同一用户恶意进程；
- Node 提供稳定跨平台 advisory lock；
- 引入 native helper、daemon、多用户或远程文件系统；
- 发现双 writer、generation 回退、repair 穿过活跃 owner或证据丢失。
