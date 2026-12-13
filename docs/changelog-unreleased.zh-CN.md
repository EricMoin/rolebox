# 未发布变更日志 · 工作区与 `f3b0c7b` 的决策对照

**比较范围**为 `dev` 的 `f3b0c7b` 到 2026-12-14 审查时的工作区，含未跟踪源码和测试。包版本仍为 `2.7.0`。下文的“旧”指该提交实际运行的代码，“新”指这批待提交修改。旧文档已经提到、但旧代码未兑现的行为也单独注明。

## 对现有用户影响最大的三处

1. **把 `lsp_rename` 当预览用的流程会写盘。** 旧工具向语言服务器取得编辑列表后直接生成摘要，摘要甚至写着 “Files modified”。新工具会修改工作区文件，再报告实际改动。只需判断某个符号能否改名时，可用 `lsp_prepare_rename` 查看范围和占位名。它不提供完整的跨文件改名预览。只读角色应在工具策略中关闭 `lsp_rename`。[改名实现](../src/lsp/tools/rename.ts) · [行为测试](../tests/lsp/tool-rename-behavior.test.ts)
2. **Pi 旧 fork 的可见性变了。** 旧实现把投影后的消息逐行写入新 JSONL，没有原生会话头。新实现按 Pi 会话头识别文件，只读取当前分支，并通过宿主会话 API 创建 fork。旧实现生成的无头文件会从原生会话列表中消失，文件仍在磁盘上。已有依赖这类历史记录的流程需要核对。[会话读写](../src/platform/adapters/pi/session/session.ts) · [原生格式及旧文件用例](../tests/platform/adapters/pi/session/native-session.test.ts)
3. **同步技能前要留意全局技能目录里的手写文件。** 新清理逻辑会保留含额外文件的包装目录，但也会删除名字以 `rolebox--` 开头的普通文件。用空角色列表同步也能触发。下文“已复现的问题”记录了验证条件。[技能同步](../src/sync/skill-symlinks.ts)

## Dispatch：谁的预算、何时算结束、结果能保留多久

| 场景 | 旧行为 | 新决策及实际影响 |
|---|---|---|
| 只有某个角色配置了预算 | 已有请求和会话预算，也已有每个角色的配置表，但后台采样器根据管理器的全局配置决定是否启动和多久唤醒。 | 任一角色启用限制即可启动采样。调度器取需要采样的配置中的最短间隔，各任务再按所属角色的间隔和上限检查。热重载更新配置后会重新安排采样。[角色配置](../src/dispatch/completion/orchestrator-config.ts) · [采样实现](../src/dispatch/budget/budget-sampler.ts) |
| 宿主工作目录与项目目录不同 | 预算文件本来就在 `.rolebox/state` 下，但管理器先用 `process.cwd()` 创建 tracker，之后切换任务存储目录时没有一起切换预算。 | 优先用项目目录初始化。运行中切换目录时，先尝试写回旧项目，再清空用量映射并读取新项目的账本。预算文件写入失败时保留待写状态并退避重试。[管理器](../src/dispatch/core/manager.ts) · [预算存储](../src/dispatch/budget/budget-tracker.ts) |
| 子任务请求人工批准 | 已有 `awaiting_approval` 和内部批准、拒绝方法，通用 dispatch 工具目录没有暴露这两个操作。 | 提供这些 dispatch 工具的宿主上，父会话可调用 `approve_task` 令任务完成，或调用 `reject_task` 令其以指定原因失败，也可取消。暂停本身不触发终态通知，作出决定后清除该会话的暂停信号。[工具注册](../src/dispatch/tools.ts) · [状态转换](../src/dispatch/completion/task-outcomes.ts) |
| 多个子任务中有一个失败、超时或取消 | 不同入口各自做清理和通知，部分路径向父会话传入固定的剩余任务数。重开任务时，前一次异步结果可能随后才返回。 | 终态入口共用收尾逻辑。通知按实际在途任务数生成，最后一项进入可重试的发件箱；读取结果后再核对任务状态和重开次数，过期的结果不会覆盖新一轮。[统一收尾](../src/dispatch/core/task-finalizer.ts) · [结果写回](../src/dispatch/completion/result-materializer.ts) |
| `task_retry` 带 `reset_budget` | 工具说明把已取消任务列为可重试；重试前扣除旧会话用量，重开失败也没有恢复。 | 明确只接受 `completed`、`error`、`timeout`。失败时尝试恢复用量，但当前回滚会覆盖同时运行的兄弟任务新增的用量，见下文预算复现。[重试入口](../src/dispatch/query/task-tools.ts) |
| 主记录已清理，或结果获取失败 | 部分输出路径把获取错误呈现成空的完成结果。只有结果文件可用时，导出会填入默认状态、角色或时间。 | `dispatch_output` 区分获取失败与保留期内仍可读的结果。`task_export` 对缺失元数据输出 JSON `null`，尚未产出结果的任务不会写出文件。依赖导出 JSON 的调用方需要接受空状态和空时间。[输出工具](../src/dispatch/tools.ts) · [导出工具](../src/dispatch/query/task-tools.ts) |
| 两处同时保存检查点，或旧文件损坏 | 各次读改写可能竞争同一个临时文件；读取异常可被当作空检查点重新开始。 | 同进程的多个 store 实例按检查点路径串行读改写，每次使用独立临时文件。保存时发现结构损坏，会先隔离原文件；其他读取错误向上传递。清理过期文件时，一个坏文件不会中断整批。[检查点存储](../src/dispatch/checkpoint/checkpoint-store.ts) |

查询工具也有可见变化。`dispatch_status` 区分本轮的工具调用次数和会话总消息数，重开时重置前者。`task_graph(depth: 1)` 包含直接子任务。`context_assemble` 在部分会话读取失败时保留成功匹配并报告跳过数，所有来源都失败时返回失败原因。[任务观察](../src/dispatch/core/task-observation.ts) · [任务查询](../src/dispatch/query/task-tools.ts) · [上下文汇总](../src/dispatch/query/context-assemble.ts)

## Graph：一次节点失败和整次运行停止有不同后果

| 场景 | 旧行为 | 新决策及实际影响 |
|---|---|---|
| A 节点超时，B 节点正在等待审批 | 停止命令会按 run 清理待审批记录。只停止 A 的一次尝试，也可能使 B 的审批过期。 | 节点级 `failure` 或 `timeout` 只结束指定尝试，B 的审批仍可回答。整次运行的 `cancel` 或 `budget-stop` 才会一次性使该 run 的待审批记录过期。[停止命令](../src/graph/control/stop-command.ts) |
| 操作方重试整次 run | 替换旧 run 时会处理到期的审批，但旧 run 里仍在有效期内的待审批记录可以留下。 | 关闭旧 run 和将它余下的待审批记录标为过期在同一事务完成，返回值 `expiredApprovals` 列出这些记录。已作出的决定保留。[重试命令](../src/graph/control/retry-command.ts) · [重执行审批测试](../tests/graph/run-reexecution-approvals.test.ts) |
| 两个进程同时写同一 GraphStore | 独立写操作默认从延迟事务开始。一个进程先读、再尝试升级写锁时，可能立即得到锁错误。 | 独立写事务用 `BEGIN IMMEDIATE` 先取得写入资格，再读取状态并判定是新增、重复还是冲突。现有事务中的操作继续加入同一事务。[事务边界](../src/graph/store/store-transactions.ts) · [跨进程测试](../tests/graph/store-concurrency-p1.test.ts) |
| 载入之前保存的编译计划 | 部分缺失的完成索引会被当作空索引，重复的循环组 ID 缺少对应的校验。 | 载入时重验循环组 ID、完成索引形状和节点预算。过去能读入的畸形计划现在可能被拒绝。信任命令绑定也要求绝对 `cwd`，无效绑定不会安装。[计划校验](../src/graph/compiler/plan.ts) · [命令绑定](../src/graph/policy/acceptance-primitives.ts) |
| 节点提交文件作为验收证据 | 校验器一次性读入整个文件。 | 每个证据文件上限为 **16 MiB**，打开前后核对文件，并在读取中继续计数。依赖更大证据的节点需要提供符合上限的实际验收材料。[证据校验](../src/graph/outcome/validators.ts) |

## 各宿主的行为差异

| 宿主及操作 | 旧行为 | 新决策及实际影响 |
|---|---|---|
| Codex 创建 worker、读取历史 | 按启动权限复用执行连接，记住的线程数量有界，执行连接本身没有独立的数量和空闲时间上限。 | 默认最多 **16** 个执行连接，空闲 **60 秒**回收。达到上限先回收空闲连接，全部活跃时拒绝新建。连接被回收后可用读连接查看历史，继续发送 prompt 需要新线程。启动期间误回收的问题见下文。[连接池](../src/platform/adapters/codex/session/connections.ts) · [会话适配器](../src/platform/adapters/codex/session.ts) |
| Codex fork 与断线 | 创建线程时会验证返回的 executor 绑定，fork 缺少同样的检查。执行连接丢失后的原生状态为 `unknown`，图可能持续等待。 | 创建和 fork 都要求返回的唯一环境匹配受控 executor。外部断线时原生状态仍为 `unknown`，Graph 单独记录在途尝试失败；主动关闭宿主不会产生这条失败决定。[app-server](../src/platform/adapters/codex/app-server/app-server.ts) · [图宿主](../src/platform/adapters/codex/graph/graph-host.ts) |
| Codex MCP 与配置同步 | stdio 逐行拼接、直接写响应，显式 `arguments: null` 等同空对象。同步托管配置块时直接写回配置文件。 | 默认单行输入上限 **16 MiB**，超限返回 `-32600` 并停止接收后续请求；输出在背压解除后继续。省略参数仍可使用空对象，显式 `null` 会报工具参数错误。托管配置块通过同目录临时文件落盘，检测到并发编辑时重新读取，最多尝试四次。[协议入口](../src/platform/adapters/codex/mcp/server.ts) · [配置更新](../src/platform/adapters/codex/installation/plugin-config.ts) |
| Pi 选角色，再清除或恢复会话 | 选角色可切换模型，但没有保存第一次切换前的基础模型；恢复激活主要依赖消息事件。 | 保存原模型的 provider 和 ID，跨角色切换及 `/resume` 后仍可用 `/role none` 恢复。原生 `session_start` 的 startup、reload、resume、fork 原因会重放最后一条用户消息，避免在普通助手消息上反复读历史。[角色切换](../src/platform/adapters/pi/roles/role-switcher.ts) · [激活恢复](../src/platform/adapters/pi/hooks/chat-activation.ts) |
| Antigravity 执行工具或等待 worker | `PreToolUse` 内部异常会返回允许，状态锁未取得时有无锁写入的路径。服务轮询遇到未知 `runState` 可能一直等待。 | `PreToolUse` 内部异常或畸形调用返回拒绝，状态锁不可用时写入失败。通过 ConversationService 启动的 worker 连续收到未知状态达到阈值后记为失败，默认 **10 次**。[hook 入口](../src/platform/adapters/antigravity/hooks/hook-runner.ts) · [状态锁](../src/platform/adapters/antigravity/hooks/state-lock.ts) · [轮询](../src/platform/adapters/antigravity/session.ts) |
| DSH 查看某条消息时的文件差异 | 扫描整个会话并以第一次出现的文件记录去重。传入某条消息时，后续事件也可能进入结果。 | `session_diff` 指定消息后只读取该事件及以前的差异；同一文件保留截至该点最后一次上报的记录。图 worker 的资源也改为随 `agent/disposed` 释放。[会话差异](../src/platform/adapters/dsh/session/session.ts) · [差异提取](../src/platform/adapters/dsh/session/session-log.ts) · [worker 生命周期](../src/platform/adapters/dsh/execution/graph-worker.ts) |
| OpenCode v1 / v2 删除 worker 会话 | 删除事件会被转发，但两套入口对会话所属工具绑定缺少完整的释放路径，状态可能留到插件退出。 | 两个入口收到 `session.deleted` 都会定位会话并释放 worker 工具状态。长期运行的宿主可以在删除会话时回收对应绑定。[v1 入口](../src/entries/opencode.ts) · [v2 入口](../src/entries/opencode2.ts) |

## 角色、函数和开发工具

| 场景 | 旧行为 | 新决策及实际影响 |
|---|---|---|
| 在 `role.yaml` 写 `notifications` 或 `extensions` | 配置模型和消费者已有这些字段，但角色加载器没有把这两个块保留到解析结果中。 | 加载器校验并保留有效条目。角色通知在 OpenCode v1/v2、Pi 生效；角色扩展由 OpenCode 的扩展服务加载。一个角色里的错误扩展条目会告警，其他合法条目可继续加载。[加载器](../src/loader/role-loader.ts) · [宿主支持范围](../skills/rolebox-config/references/runtime.md) |
| 两个角色各有一个同名函数 | 自动激活和部分事件路径会遍历所有角色的函数，同名定义可能串到另一个角色。激活回合也会被后来的用户消息重置。 | 按当前角色选择函数；多个角色命名空间并存而角色未知时得到空集。`turn_count(n)` 从实际激活回合算起。`continue_until: user_approval()` 使用本轮真实用户消息标记，自动续写提醒不会满足它。[消息处理](../src/hooks/chat-message.ts) · [函数语义](../skills/rolebox-config/references/assets.md) |
| 解析多个子代理时其中一个出错 | 子代理在并行解析时直接写共享函数表，父角色最终被跳过也可能留下部分注册。 | 每个角色先用本地函数表完成解析，成功后才发布。父角色失败时，下次查询不会看见这个失败角色遗留的子代理函数。[角色解析](../src/resolver/orchestrator.ts) · [边界测试](../tests/resolver/orchestrator-hardening.test.ts) |
| 技能、函数或引用的 Markdown 带 YAML 文件头 | 解析器按 `---` 前缀定位分隔符，`----` 或 `--- text` 也可能被识别为边界。 | 分隔符必须单独成行，支持尾部空格和 CRLF。文件头 YAML 出错时，解析结果保留结束分隔符之后的正文，调用方可以分别处理元数据错误和正文。[文件头解析](../src/resolver/frontmatter.ts) · [分隔符用例](../tests/resolver/frontmatter.test.ts) |
| 技能和引用通过符号链接共享 | 技能按候选路径选择首个命中项，命中后缺少对实际目标目录的约束。 | 检查实际路径。打包的内建 `rolebox-config` 可通过同步器创建的直达目录链接加载；其他指向声明范围外的技能或引用会被跳过。依赖外部链接共享技能的安装需要调整目录布局。[技能解析](../src/resolver/skill-resolver.ts) · [引用解析](../src/resolver/reference-resolver.ts) |
| 热重载时又保存了一次文件 | 一轮重载期间和结束后的短窗口会抑制事件。本轮结束清空积累项，后一次保存可能没有触发重新解析。 | 先取走本轮变更，执行期间新到的事件留待下一轮。单角色技能快速重载也重新收集角色与技能的引用，再更新提示词。当前实现会把部分自身写入也排进下一轮，见下文。[热重载服务](../src/core/services/hot-reload-service.ts) |
| `session_read` 同时传角色过滤和分页 | 先从完整历史取一页，再在格式化时过滤；例如第一页都是用户消息时，请求两条助手消息也可能得到空页。 | 先按角色过滤，再按时间正序做 `offset` 和 `limit`。请求前两条助手消息会得到真正的前两条，显示编号保留原始会话位置。[读取工具](../src/session/session-inspect-tools.ts) |
| LSP 同时编辑多个位置或查询多个语言 | 改名只汇报编辑；旧编辑应用逻辑缺少重叠检查。工作区符号查询逐台请求，服务器错误可能表现为空结果。 | 改名、格式化和代码操作共用编辑校验。重叠范围、版本不匹配或不支持的文件资源操作会被相应工具拒绝；符号查询并行汇总支持该能力的服务器，并列出失败的服务器。[编辑校验](../src/lsp/tools/edits.ts) · [符号查询](../src/lsp/tools/symbols.ts) |
| 只读工作区打开已有记忆库 | 打开时会进入 schema 写事务，即使表、索引和触发器已经齐全，读取也可能因此失败。 | 先只读验证 schema，结构齐全的只读库可用于检索，并跳过访问计数写入。写操作返回明确的只读错误。缺失触发器时仍有索引修复缺口，见下文。[连接管理](../src/memory/store-connection.ts) · [schema 检查](../src/memory/schema.ts) |
| 宿主收到 `SIGTERM` 或 `SIGINT` | 状态同步刷盘后立即开始释放资源，异步清理尚未完成就可能重新发出信号。 | 信号路径等待已注册的清理任务，默认上限 **5 秒**；进程 `exit` 路径只做同步刷盘。与宿主一次性信号监听器共存时仍有时序问题。[退出协调器](../src/core/process-shutdown.ts) |

## 哪些大 diff 主要来自拆文件

| 原入口 | 原文件行数变化 | 现在从哪里读实现 |
|---|---:|---|
| Graph 编译器 `compile.ts` | 1,748 → 50 | 节点、边、循环组、验收和完成策略各有编译模块。[编译目录](../src/graph/compiler/) |
| `graph-store.ts` | 2,882 → 20 | 入口保留导出，连接、事务、审批、运行记录及宿主绑定分别维护。[存储目录](../src/graph/store/) |
| Dispatch `completion-evaluator.ts` | 792 → 26 | 判定步骤、存活检查、状态转换和任务收尾已拆开。[完成判定目录](../src/dispatch/completion/) |
| DSH 插件入口 `dsh.ts` | 2,177 → 1,361 | 配置、插件契约、团队接线和 Web 接口移到适配器目录。被删除的 hook provider 在旧入口就没有挂载；DSH 的角色提示和工具策略仍走宿主各自的接口。[DSH 入口模块](../src/platform/adapters/dsh/entry/) · [宿主契约](dsh-plugin-contract.md) |
| 团队 `runtime.ts` | 853 → 108 | 成员命令、暂停与恢复、投递循环、会话访问和共享状态分开。测试也按成员、投递、恢复、控制拆分。[团队运行时](../src/team/) · [测试目录](../tests/team/) |

## 已复现的问题

以下六项均在本次工作区实现上复现。**P1** 两项涉及用户文件丢失或服务反复重启。**P2** 四项各有明确触发条件。

| 优先级 | 触发条件 | 实测结果 | 修正方向 |
|---|---|---|---|
| P1 | 在全局技能目录放一个普通文件 `rolebox--notes.md`，用空角色列表同步 | 文件被删除。旧版清理遍历会跳过这类普通文件。 | 清理时验证条目确实由同步器管理。[清理入口](../src/sync/skill-symlinks.ts) |
| P1 | 启用指标，重启 dispatch 时向被监听工作区写指标 JSON | 临时工作区内只手动重载一次，使用真实文件监听和指标写入器，2.5 秒内重启回调被调用 **5 次**。 | 在收集变更前排除运行时生成的状态文件，同时保留用户在重载期间的配置编辑。[事件收集](../src/core/services/hot-reload-service.ts) |
| P2 | A 用了 100 个输入 token；重试 A 时重置预算，等待期间兄弟任务 B 又用 40 个，随后重试失败 | 回滚后子任务合计 **140**，父请求只记 **100**，后续预算判断会低估用量。 | 在当前累计值上加回本次扣除量。[预算回滚](../src/dispatch/budget/budget-tracker.ts) |
| P2 | Codex 模拟 RPC 中配置读取耗时 40 ms，执行连接空闲上限设为 10 ms | 创建 worker 的调用仍在执行，连接已被回收，随后的 `thread/start` 失败。 | 创建、fork 和工具清单校验期间都应持有连接。[空闲判定](../src/platform/adapters/codex/session/connections.ts) |
| P2 | rolebox 注册信号监听器后，宿主通过 `once` 监听同一 `SIGTERM` | 用事件发射器记录到宿主已经处理原信号，随后 rolebox 仍尝试补发。此时宿主的一次性监听器已移除。 | 在开始等待异步清理前记录原信号是否还有其他监听者。[信号处理](../src/core/process-shutdown.ts) |
| P2 | 在内存记忆库中移除插入触发器，写入一条记录，再执行 schema 修复 | 主表有 **1 条**，schema 检查通过，搜索该词返回 **0 条**。重建的触发器只覆盖之后的写入。 | 修复缺失的同步触发器时，同时从主表重建全文索引。[索引修复](../src/memory/schema.ts) |

## 范围与验证

审查快照计数在新增本日志前取得。**1,221 个路径**中，源码 580 个、测试 628 个、文档 8 个、随包配置指南 5 个。Git 状态为修改 780、删除 29、未跟踪 412，暂存区为空。809 个已跟踪文件合计增加 50,497 行、删除 68,825 行；这两项行数没有计入 412 个未跟踪文件。拆出的新模块和测试是这次实现的一部分。

两轮核对共运行 **24 个测试文件、282 个定向用例**，最终均通过。首轮 253 个覆盖预算持久化、GraphStore 跨进程写入、run 重执行、宿主投递、热重载、退出处理和会话工具等；第二轮 29 个专门核对 LSP 改名写盘、Pi 原生会话与 fork、按角色生效的派发配置。`npm run typecheck` 和 `git diff --check` 均通过。三个跨进程用例首次因沙箱文件监听报 `EMFILE` 退出，在可用的监听环境中重跑通过。六项已知问题来自另外的最小验证。验证范围限于这些切片，未运行全量测试或所有宿主的端到端流程。

在同一工作区可用以下命令核对基线、已跟踪差异和新增实现。最后一条示例直接读取旧版改名工具，便于和当前实现逐行对照。

```sh
git rev-parse --short HEAD
git diff --stat f3b0c7b
git ls-files --others --exclude-standard
git show f3b0c7b:src/lsp/tools/rename.ts
```
