import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import activate from "../index.ts";

type Handler = (event: any, ctx: any) => any;

function createMockPi(cwd: string, completionTitles: string[]) {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: Handler }>();
	const entries: any[] = [];
	let sessionName: string | undefined;
	let completionCount = 0;

	const pi: any = {
		on(event: string, fn: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerCommand(name: string, def: { handler: Handler }) {
			commands.set(name, def);
		},
		getSessionName() {
			return sessionName;
		},
		setSessionName(name: string) {
			sessionName = name;
			// 模拟 pi 内部在 setSessionName 时派发 session_info_changed
			void emit("session_info_changed", { type: "session_info_changed", name });
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", customType, data });
		},
	};

	const ctx: any = {
		mode: "tui",
		cwd,
		model: { provider: "mock", id: "mock-model" },
		sessionManager: {
			getCwd: () => cwd,
			getEntries: () => entries,
		},
		modelRegistry: {
			async complete() {
				const text = completionTitles[completionCount] ?? "默认总结标题";
				completionCount += 1;
				return { content: [{ type: "text", text }] };
			},
		},
		ui: {
			notify() {},
		},
	};

	async function emit(event: string, payload: any) {
		for (const fn of handlers.get(event) ?? []) {
			await fn(payload, ctx);
		}
	}

	function pushTurn(userText: string, assistantText: string, totalTokens: number) {
		entries.push({
			type: "message",
			message: { role: "user", content: userText },
		});
		entries.push({
			type: "message",
			message: {
				role: "assistant",
				content: assistantText,
				usage: { totalTokens },
			},
		});
	}

	return {
		pi,
		ctx,
		emit,
		pushTurn,
		getSessionName: () => sessionName,
		setManualSessionName: async (name: string | undefined) => {
			sessionName = name;
			await emit("session_info_changed", { type: "session_info_changed", name });
		},
		getCompletionCount: () => completionCount,
		runCommand: (name: string) => commands.get(name)?.handler("", ctx),
	};
}

/** 创建一个假 herdr-app CLI，把 tab.rename / pane.rename 调用记录到 JSON 文件并更新内存状态。 */
function createFakeHerdrApp(dir: string) {
	const stateFile = join(dir, "herdr-app-state.json");
	const logFile = join(dir, "herdr-app-calls.jsonl");
	const binPath = join(dir, "fake-herdr-app");

	writeFileSync(
		stateFile,
		JSON.stringify({
			spaces: [
				{
					id: "sp1",
					machine: null,
					tabs: [
						{
							id: "tb1",
							name: "1",
							terminals: [{ terminal: "t99", pane: "p99", name: null }],
						},
					],
				},
			],
		}),
	);
	writeFileSync(logFile, "");

	const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const stateFile = ${JSON.stringify(stateFile)};
const logFile = ${JSON.stringify(logFile)};
const args = process.argv.slice(2);
appendFileSync(logFile, JSON.stringify(args) + "\\n");
const state = JSON.parse(readFileSync(stateFile, "utf8"));
if (args[0] === "ls") {
  process.stdout.write(JSON.stringify(state));
  process.exit(0);
}
if (args[0] === "do" && args[1] === "tab.rename") {
  const id = args[args.indexOf("--id") + 1];
  const name = args[args.indexOf("--name") + 1];
  for (const s of state.spaces) {
    for (let i = 0; i < s.tabs.length; i++) {
      if (s.tabs[i].id === id) s.tabs[i].name = name === "" ? String(i + 1) : name;
    }
  }
  writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
process.exit(0);
`;
	writeFileSync(binPath, script);
	chmodSync(binPath, 0o755);

	return {
		binPath,
		readState: () => JSON.parse(readFileSync(stateFile, "utf8")),
		readCalls: () =>
			readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as string[]),
	};
}

describe("auto-title lifecycle with herdr-app", () => {
	it("首条消息即时占位 -> 首轮结束总结并附带 git root -> 未达阈值不重算 -> 退出还原", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "auto-title-test-"));
		const prevEnv = {
			HC_TERMINAL_ID: process.env.HC_TERMINAL_ID,
			HERDR_APP_BIN_PATH: process.env.HERDR_APP_BIN_PATH,
			HERDR_TAB_ID: process.env.HERDR_TAB_ID,
			HERDR_WORKSPACE_ID: process.env.HERDR_WORKSPACE_ID,
			PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		};

		try {
			const fake = createFakeHerdrApp(tmp);
			process.env.HC_TERMINAL_ID = "t99";
			process.env.HERDR_APP_BIN_PATH = fake.binPath;
			delete process.env.HERDR_TAB_ID;
			delete process.env.HERDR_WORKSPACE_ID;
			process.env.PI_CODING_AGENT_DIR = tmp;

			// 使用本仓库子目录，验证自动向上解析出 git root 目录名 pi-agent-config
			const subCwd = join(process.cwd(), "extensions", "auto-title");
			const mock = createMockPi(subCwd, ["优化 herdr-app 改名"]);
			activate(mock.pi);

			await mock.emit("session_start", { reason: "startup" });

			// 1. 用户敲下首条消息（模拟模板展开前原文 vs 展开后长文本）
			await mock.emit("input", {
				type: "input",
				text: "优化 auto-title 在 herdr-app 里的自动重命名",
				source: "interactive",
			});
			await mock.emit("before_agent_start", {
				type: "before_agent_start",
				messageType: "user",
				prompt: "【模板展开后的超长系统指令...】\n真正的问题",
			});

			// 立刻占位，零模型调用，且 tab 带 git root 目录名
			assert.equal(mock.getCompletionCount(), 0);
			assert.equal(mock.getSessionName(), "优化 auto-title 在…");
			assert.equal(
				fake.readState().spaces[0].tabs[0].name,
				"优化 auto-title 在… · pi-agent-config",
			);

			// 2. 第一轮结束：自动总结替换占位标题，且仍带 git root 目录名
			mock.pushTurn("优化 auto-title 在 herdr-app 里的自动重命名", "已分析完成", 1500);
			await mock.emit("agent_settled", { type: "agent_settled", aborted: false });

			assert.equal(mock.getCompletionCount(), 1);
			assert.equal(mock.getSessionName(), "优化 herdr-app 改名");
			assert.equal(
				fake.readState().spaces[0].tabs[0].name,
				"优化 herdr-app 改名 · pi-agent-config",
			);

			// 3. 第二轮未达 refreshTokens：不覆盖也不重算
			await mock.emit("input", {
				type: "input",
				text: "顺便加一下单元测试",
				source: "interactive",
			});
			await mock.emit("before_agent_start", {
				type: "before_agent_start",
				messageType: "user",
				prompt: "顺便加一下单元测试",
			});
			mock.pushTurn("顺便加一下单元测试", "测试已添加", 2000);
			await mock.emit("agent_settled", { type: "agent_settled", aborted: false });

			assert.equal(mock.getCompletionCount(), 1);
			assert.equal(mock.getSessionName(), "优化 herdr-app 改名");

			// 4. 用户手动 /name 改名：顺手同步到 tab，且之后不再自动覆盖
			await mock.setManualSessionName("手动命名");
			assert.equal(
				fake.readState().spaces[0].tabs[0].name,
				"手动命名 · pi-agent-config",
			);
			mock.pushTurn("继续聊", "好的", 25000);
			await mock.emit("agent_settled", { type: "agent_settled", aborted: false });
			assert.equal(mock.getCompletionCount(), 1);
			assert.equal(mock.getSessionName(), "手动命名");

			// 5. 退出 pi：传 --name "" 还原为未命名状态
			await mock.emit("session_shutdown", { type: "session_shutdown" });
			assert.equal(fake.readState().spaces[0].tabs[0].name, "1");
			const renameCalls = fake
				.readCalls()
				.filter((args) => args[0] === "do" && args[1] === "tab.rename");
			assert.equal(renameCalls.at(-1)?.at(-1), "");
		} finally {
			for (const [key, value] of Object.entries(prevEnv)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
