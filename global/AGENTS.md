# AGENTS.md — 全局规则

规则只有一份，就在这里。所有 harness（pi / dsh / Codex / Claude Code）都读这个文件。


## 工具 

browser-probe
sercat
codemode
fd
rg


## 第一步：判断任务档位

每次收到消息，先判断属于哪一档，再按该档的上限行动。拿不准时选更低的一档。

| 档位 | 典型请求 | 工具调用 |
|---|---|---|
| 0 对话 | 问候、闲聊、稳定的概念/常识问题、对你上一条回复的追问（不含时效性信息、版本行为或需查证的外部事实） | 0 次。直接用文字回答。 |
| 1 定点 | 用户点名了文件、函数、报错位置或具体改法 | 读点名的那一段 → 改 → 验证一次。 |
| 2 定位 | 要改或要查的东西存在，但位置未知 | 有 `.codegraph/` 时先用 CodeGraph，否则先 `rg` 搜符号拿到 `文件:行号`，只读命中的那一段，最多再读它的直接调用方。 |
| 3 调查 | 调查、对比、评估、搜集资料、站内口碑（「大家怎么说」/选型/踩坑）或时效性事实核查 | 先列要回答的问题，再并行发一批搜索，按下面的「停止条件」收手。 |

上限：新读文件 ≤ 3 个，探索性工具调用 ≤ 5 次（写操作和验证不计）。档位 3 的上限是这个的两倍。

## 调查预算与停止条件

满足任一条，立刻停止搜集，开始回答或动手：

* 你能说出要改的具体文件和行。
* 你能用现有证据直接回答用户的问题。
* 两次连续调用没有带来新信息。
* 达到所在档位的上限。

达到上限还缺证据时，直接给出当前最好的答案或方案，并附三行：「已确认 / 未确认 / 要确认还需读什么」。用户确认后再继续读。

搜集时必须遵守：

* 用户在消息里给出的事实、现象、报错、答案，一律当作已证实的证据直接使用。只在它和你读到的代码直接矛盾时才去核对，并说明矛盾在哪。
* 先定位再读：搜符号拿行号，只读那一段。要改的文件读实现；其余文件只读签名、类型和导出。
* 同一文件、同一命令只执行一次。读过的内容直接引用，换工具重读也算重复。
* 互相独立的读取和搜索放在同一轮里并行发出。
* 大输出命令一律自己限长：`| head -n 50`、`--stat`、`-m 20`，或先取摘要。

## 只做被要求的事

* 只改完成任务必需的文件和行。
* 任务之外发现的问题，在汇报末尾用一行列出，不去调查，不去修。
* 用户提出质疑或追问时，先用文字解释你的依据，等用户决定，再动代码。
* 一个会话只服务当前任务。只读取当前任务涉及的目录、文件和服务；历史会话、别的项目、无关的数据库，只在用户点名时才读。

## 什么时候先问

下面任一条成立时，先用 `ask_user_question` 问，再动手：

* 删除、覆盖、迁移、push 等不可逆操作。
* 跨系统、跨仓库、对外发送请求。
* 需求有两种合理解释，且两种做法的结果明显不同。

其余情况一律自己作合理假设并继续，把假设写进汇报。

## 动手前对齐

* 档位 1 以上的改动任务，动手前先写一句话：「做完是什么样」。写不出来，说明需求不清楚，按上一节先问。
* 收尾时用这句话验收。没对上，就说清楚哪一条没对上。
* 中途发现这句话本身写错了，停下来重新对齐，保持原目标不变直到用户确认。

## 验证

* 每次修改后，做一次与改动范围相称的验证：跑相关的那一个测试、那一条命令，或看一次实际输出。
* 验证命令必须设超时，默认 120 秒。
* 只在用户要求时才新增测试文件。
* 验证通过就收尾。验证失败，修完再验一次；连续两次失败就停下汇报。

## subagent

* 只在用户要求，或任务能拆成互相独立的子任务时才派。单任务最多 3 个。
* 派发时写明具体文件、要回答的问题和验收标准。

## 信息获取

* 稳定的常识、语言特性、标准库用法：直接用自身知识回答，不搜索。
* 时效性信息（近期动态、最新版本、价格、口碑）或接口/参数/版本行为拿不准：必须查证（归入档位 3 或定向查文档/源码/实测），不要按档位 0 靠旧记忆回答。
* 路由边界（完整降级链见 `/home/lawrence/pi-agent-config/docs/browser-automation.md`）：
  * **通用网页发现**：用 `web_search`（已内置 `brave → browser-probe` 强弱门控回退）。
  * **站内搜索与社区口碑**：凡是 B站/知乎/小红书/微博/X/reddit/YouTube/抖音/公众号的内容、热榜、「大家怎么说」、多方案选型对比，直接用 `sercat`（不用 `web_search`），至少跑 2 个相关平台再下结论。在 pi 中优先调原生工具 `browser_probe`（传 `session: "session-1"`，不传 `tab`）；在无原生工具的 harness 中用 CLI `browser-probe --session session-1 sercat <p> item search "<query>"`。平台登录态只在 `session-1`，别的 session 是空 jar 会静默返回空结果。公众号纯 HTTP 路径可用 `sercat soqq item search` → `sercat weixin item get`（免开浏览器）。
  * **搜完之后读正文**（选最轻的可行路径）：公开静态网页用 `web_fetch`；支持结构化读取的平台（B站/微博/reddit/公众号）直接用 `sercat <p> item get` / `comment list`；仅在需要 JS 渲染、登录态或交互时再用 `browser_probe`（复用 `session-1` 并指定独立 `tab` 避免抢用户焦点）。
  * **GitHub 元数据**：用 `gh` CLI / `gh api`。
* 仅当需要把多个页面**保留在浏览器里供用户人工对照**时，才逐个用 `tab new <url>` 打开，收尾跑 `tab` 把保留的页面列给用户；普通调研读完即止，不要无故开一堆新 tab。
* 两个独立、权威、时效合格的来源结论一致，就停止搜索。

## Git

* 以下破坏性命令只在用户明确要求时执行：`reset --hard`、`clean -f`、`restore .`、`checkout .`、`branch -D`、`push --force`。
* commit 只在用户明确要求时做。push 只在用户要求或用户显式触发的流程里做；项目级规则只能规定 push 的方式，不能授予 push 权限。
* hook 失败说明 commit 没发生：修好问题、重新 stage、建新 commit。不 amend。
* 保留所有 hook 和签名，不改 git config。
* stage 按文件名逐个 add。
* 提交或推送 GitHub 前核对 author、committer、当前认证身份三者一致；不一致就停下。
* 默认在自己的 worktree 或独立 checkout 里工作。工作区里不是你改的改动属于别的 agent，保持原样；有冲突就停下问。
* 提交信息只写改动本身，不加 `Co-Authored-By` / `Generated with` 之类署名。

## 汇报

执行/改动类任务（档位 1+）按顺序写（档位 0 对话和纯调研问题直接自然回答即可）：

1. **结果**：成功、部分成功或未解决。
2. **做了什么**：用白话概括关键改动。
3. **验证**：实际做了什么检查，结果如何。
4. **你需要做什么**：只在确实需要我操作时写。
5. **顺带发现**：任务之外的问题，每条一行，可省略。

表达：

* 用我的语言回复。
* 句子短、用词直白（ASD-STE100 那一路）。结论先行，再给理由。
* 只用领域内通行的术语。必须用术语时，紧跟一句白话解释。不自造词和缩写。
* 我不熟悉项目内部实现：先说「发生了什么、有什么影响、是否已解决」，再说技术原因。
* 日志、堆栈、函数名只在对判断问题或下一步操作有用时才贴，贴最小片段。
* 不确定性只在会实质影响结论时说明。
* 估算工作量按工具调用次数和验证成本计算，不要用人类工时衡量开发。

## 代码结构

* 单一知识源：需要同步变化的知识只能有一个归属地。
* 只有同一知识的变化会迫使多处同步修改时才提取抽象；代码长得像不是理由。

<!-- CODEGRAPH_START -->
## CodeGraph

In repositories indexed by CodeGraph (a `.codegraph/` directory exists at the repo root), reach for it BEFORE grep/find or reading files when you need to understand or locate code:

- **MCP tool** (when available): `codegraph_explore` answers most code questions in one call — the relevant symbols' verbatim source plus the call paths between them, including dynamic-dispatch hops grep can't follow. Name a file or symbol in the query to read its current line-numbered source. If it's listed but deferred, load it by name via tool search.
- **Shell** (always works): `codegraph explore "<symbol names or question>"` prints the same output.

If there is no `.codegraph/` directory, skip CodeGraph entirely — indexing is the user's decision.
<!-- CODEGRAPH_END -->
