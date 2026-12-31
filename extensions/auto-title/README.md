# auto-title

自动为 pi 会话起短标题，并在 `herdr-app`（及旧版 `herdr`）里同步 tab / 分屏 pane 的名字。

解决的是「开着一堆 agent tab，第一轮还没跑完或者只看序号根本认不出哪个在干什么、在哪个项目里」。

## 行为

1. **首条消息即时占位（零延迟）**：用户发出第一条消息时（`before_agent_start`，优先读取 `input` 捕获的模板展开前原文），立刻清洗并截断为短标题写入会话名与 tab 名，不等第一轮跑完，不额外消耗模型。
2. **首轮结束模型总结**：第一轮彻底结束（`agent_settled`，跳过 `aborted`）时，若当前标题仍是首条消息占位或尚未命名，调用当前会话模型总结为精炼短标题替换它。
3. **后续按 token 刷新**：距上次模型总结累计新增 `refreshTokens` 个 token（每轮 assistant 的 `usage.totalTokens` 之和）才重新总结。
4. **附加项目目录名**：同步到 `herdr-app` / `herdr` tab 时，默认自动附加项目目录名（优先向上查找 `.git` 取 git root 目录名，否则取当前 `cwd` 目录名），格式为 `标题 · 目录名`。`pi` 自身的会话名保持纯标题，避免与 pi 终端标题里的目录名重复。
5. **保护手改**：当前会话名与本扩展上次写入的不一致（`pi -n` 启动或手动 `/name`），不再自动覆盖；在 pi 内手动 `/name` 改名时会顺手同步一次 tab 名。人手改过的 tab 名同样不碰。
6. **静默失败**：模型不可用、对话为空、标题无变化 —— 都静默返回，不动旧标题，不刷屏。

## herdr-app / herdr 同步

仅在交互式 TUI（`ctx.mode === "tui"`）下同步宿主标签，避免 `pi -p` 或后台 subagent 误改宿主终端。

- **优先 `herdr-app`**（检测到 `HC_TERMINAL_ID`）：通过 `herdr-app ls` 定位当前终端所在的 tab 与 pane：
  - 单终端 tab：调用 `herdr-app do tab.rename --id <tabId> --name "<标题 · 目录>"`；
  - 同 tab 分屏多终端：只改当前 pane（`herdr-app do pane.rename --pane <paneId> --name "<标题 · 目录>"`），不互相覆盖整个 tab 名；
  - 退出 pi 或 `/new` 切到无名新会话时，传 `--name ""` 干净还原为未命名状态（`tab.named = false`）。
- **兼容旧 TUI `herdr`**（检测到 `HERDR_TAB_ID` 与 `HERDR_WORKSPACE_ID`）：继续使用 `herdr tab list` / `herdr tab rename`，退出时改回序号。
- 都不在时只写 pi 会话名，不调任何外部命令。

| 时机 | 干的事 |
|---|---|
| 首条消息发出（`before_agent_start`） | 立即用用户原文截断占位并同步 tab |
| 首轮结束 / 达到 `refreshTokens`（`agent_settled`） | 模型总结替换并同步 tab |
| 手动 `/name`（`session_info_changed`） | 顺手把新会话名同步到 tab，之后停止自动覆盖 |
| 恢复/切换会话（`session_start`） | 有名则补同步 tab，切到无名新会话则还原 |
| 退出 pi（`session_shutdown`） | 将本扩展写过的 tab / pane 还原为未命名 |

## 为什么要 await 在 `agent_settled` 里

handler 返回之后 `ctx` 会被守卫作废（`This extension ctx is stale after session replacement or reload.`），异步续做拿不到可用的 `ctx`。所以模型调用必须在 `agent_settled` handler 内 `await`。

## 命令

只有 `/retitle`：立刻强制调用模型重算一次，**会覆盖手改的会话名和 tab 名**。

不注册工具：它是给人用的，不是给模型调的。

## 配置

读 `$PI_CODING_AGENT_DIR/extensions/auto-title.json`（默认 `~/.pi/agent/extensions/auto-title.json`）。文件不存在或字段缺失就用默认值；坏 JSON 也退回默认值。

```json
{
  "refreshTokens": 20000,
  "maxWidth": 20,
  "promptMaxWidth": 20,
  "allowAscii": true,
  "excerptChars": 6000,
  "includeFolder": true
}
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `refreshTokens` | `20000` | 距上次模型总结累计新增多少 token 后刷新。 |
| `maxWidth` | `20` | 模型总结标题的显示列宽上限（中文 2 列、ASCII 1 列，20 列 ≈ 10 个中文字）。兼容旧字段 `maxChars`（自动按 `× 2` 折算）。 |
| `promptMaxWidth` | `20` | 首条用户消息即时占位的显示列宽上限，缺省跟随 `maxWidth`。 |
| `allowAscii` | `true` | 允许标题保留常见英文/技术词（如 `git`、`API`、`herdr-app`）；设为 `false` 恢复纯中文限制。 |
| `excerptChars` | `6000` | 喂给模型的对话摘录长度上限，超了留头 20% + 尾 80%。 |
| `includeFolder` | `true` | 同步到 tab / pane 时自动附加 git root（或当前目录）名，格式 `标题 · 目录名`。 |

模型**跟随当前会话模型**（`ctx.model`），没有单独的模型配置项。

## 排查与测试

运行单元测试：

```bash
npm run test:auto-title
```

设 `PI_AUTO_TITLE_DEBUG=1` 会往 stderr 打印每一步判定：

```bash
PI_AUTO_TITLE_DEBUG=1 pi -p "随便问一句" 2>&1 | grep auto-title
```

## 依赖

- pi ≥ 1.1.0（用到 `input`、`before_agent_start`、`agent_settled`、`session_info_changed`、`pi.getSessionName()`、`ctx.modelRegistry.complete()`）。
- `herdr-app` 或 `herdr` 可选：装了且在其中运行时同步 tab / pane 名，否则只写会话名。
