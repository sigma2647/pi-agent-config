import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	DEFAULTS,
	canRenameLabel,
	cleanTitle,
	displayWidth,
	extractPromptTitle,
	findHerdrAppLocation,
	formatTabName,
	parseConfig,
	problemOf,
	projectFolderName,
	truncateByWidth,
} from "../core.ts";

describe("parseConfig", () => {
	it("空配置返回默认值", () => {
		assert.deepEqual(parseConfig(undefined), DEFAULTS);
	});

	it("兼容旧版 maxChars 配置并折算为显示列宽", () => {
		const cfg = parseConfig({ maxChars: 8 });
		assert.equal(cfg.maxWidth, 16);
		assert.equal(cfg.promptMaxWidth, 16);
	});

	it("显式 maxWidth 优先于 maxChars", () => {
		const cfg = parseConfig({ maxChars: 8, maxWidth: 24, promptMaxWidth: 18 });
		assert.equal(cfg.maxWidth, 24);
		assert.equal(cfg.promptMaxWidth, 18);
	});

	it("非法值回退默认值", () => {
		const cfg = parseConfig({
			refreshTokens: -1,
			maxWidth: 0,
			allowAscii: "yes" as unknown as boolean,
			includeFolder: false,
		});
		assert.equal(cfg.refreshTokens, DEFAULTS.refreshTokens);
		assert.equal(cfg.maxWidth, DEFAULTS.maxWidth);
		assert.equal(cfg.allowAscii, DEFAULTS.allowAscii);
		assert.equal(cfg.includeFolder, false);
	});
});

describe("displayWidth & truncateByWidth", () => {
	it("中文算 2 列、ASCII 算 1 列", () => {
		assert.equal(displayWidth("修复标题截断"), 12);
		assert.equal(displayWidth("herdr-app"), 9);
		assert.equal(displayWidth("优化 herdr-app 改名"), 19);
	});

	it("未超限保持原文，超限时按显示宽度截断并加省略号", () => {
		assert.equal(truncateByWidth("优化 herdr-app 改名", 20), "优化 herdr-app 改名");
		const cut = truncateByWidth("帮我排查一下登录接口为什么一直返回 401 错误", 16);
		assert.ok(cut.endsWith("…"));
		assert.ok(displayWidth(cut) <= 16);
	});
});

describe("extractPromptTitle", () => {
	it("提取首行有效文本并清洗 markdown 与末尾标点", () => {
		assert.equal(
			extractPromptTitle("## 修复 `auto-title` 的 tab 重命名？\n第二行详细说明", 24),
			"修复 auto-title 的 tab…",
		);
		assert.equal(extractPromptTitle("- 帮我查一下 git status。", 24), "帮我查一下 git status");
	});

	it("跳过代码围栏与空行", () => {
		const raw = "\n```ts\nconst x = 1;\n```\n\n排查这段代码为什么报错";
		assert.equal(extractPromptTitle(raw, 20), "排查这段代码为什么…");
	});

	it("解包 hc 消息标签", () => {
		const raw = '<hc from="t3 lead">修复测试超时问题</hc>';
		assert.equal(extractPromptTitle(raw, 20), "修复测试超时问题");
	});

	it("空白或纯标签返回 undefined", () => {
		assert.equal(extractPromptTitle("   \n  ", 20), undefined);
		assert.equal(extractPromptTitle("<system>\n</system>", 20), undefined);
	});
});

describe("cleanTitle & problemOf", () => {
	it("默认允许常见英文词并按列宽校验", () => {
		const cfg = parseConfig(undefined);
		assert.equal(cleanTitle("「优化 herdr-app 改名。」"), "优化 herdr-app 改名");
		assert.equal(problemOf("优化 herdr-app 改名", cfg), undefined);
		assert.ok(problemOf("这是一句明显超过二十列上限的超长标题", cfg));
	});

	it("关闭 allowAscii 时拒绝英文字母", () => {
		const cfg = parseConfig({ allowAscii: false, maxWidth: 16 });
		assert.ok(problemOf("优化 API", cfg));
		assert.equal(problemOf("优化接口", cfg), undefined);
	});
});

describe("projectFolderName & formatTabName", () => {
	it("优先取最近的 git root 文件夹名（含 worktree .git 文件）", () => {
		const existing = new Set(["/work/my-repo/.git"]);
		assert.equal(
			projectFolderName("/work/my-repo/packages/web/src", {
				exists: (p) => existing.has(p),
				home: "/home/u",
			}),
			"my-repo",
		);
	});

	it("非 git 目录回退当前目录名，家目录返回 ~", () => {
		const exists = () => false;
		assert.equal(
			projectFolderName("/tmp/scratch-box", { exists, home: "/home/u" }),
			"scratch-box",
		);
		assert.equal(
			projectFolderName("/home/u", { exists, home: "/home/u" }),
			"~",
		);
	});

	it("拼接目录名并避免重复", () => {
		assert.equal(
			formatTabName("优化自动改名", "pi-agent-config", true),
			"优化自动改名 · pi-agent-config",
		);
		assert.equal(
			formatTabName("优化 pi-agent-config", "pi-agent-config", true),
			"优化 pi-agent-config",
		);
		assert.equal(
			formatTabName("优化自动改名", "pi-agent-config", false),
			"优化自动改名",
		);
	});
});

describe("canRenameLabel", () => {
	it("允许改写空名、默认序号、程序名和本扩展写过的旧名，保护人手改名", () => {
		assert.equal(canRenameLabel("3", ["3", "Pi"], []), true);
		assert.equal(canRenameLabel("Pi", ["3", "Pi"], []), true);
		assert.equal(canRenameLabel("", ["3", "Pi"], []), true);
		assert.equal(
			canRenameLabel("旧占位 · repo", ["3", "Pi"], ["旧占位 · repo"]),
			true,
		);
		assert.equal(
			canRenameLabel("我的手改名", ["3", "Pi"], ["旧占位 · repo"]),
			false,
		);
	});
});

describe("findHerdrAppLocation", () => {
	const sample = {
		spaces: [
			{
				id: "mini/sp1",
				machine: "mini",
				tabs: [
					{
						id: "mini/tb1",
						name: "1",
						terminals: [{ terminal: "mini/t5", pane: "mini/p1", name: null }],
					},
				],
			},
			{
				id: "sp-local",
				machine: null,
				tabs: [
					{
						id: "tb-single",
						name: "1",
						terminals: [{ terminal: "t5", pane: "p-local-1", name: null }],
					},
					{
						id: "tb-split",
						name: "2",
						terminals: [
							{ terminal: "t10", pane: "p-left", name: null },
							{ terminal: "t11", pane: "p-right", name: "右屏" },
						],
					},
				],
			},
		],
	};

	it("优先匹配本机 space 的精确 terminal ID，避免被远程同名 ID 抢先命中", () => {
		const loc = findHerdrAppLocation(sample, "t5");
		assert.ok(loc);
		assert.equal(loc.spaceId, "sp-local");
		assert.equal(loc.tabId, "tb-single");
		assert.equal(loc.tabNumber, "1");
		assert.equal(loc.terminalCount, 1);
	});

	it("正确识别分屏 tab 的 terminalCount 与 pane 信息", () => {
		const loc = findHerdrAppLocation(sample, "t11");
		assert.ok(loc);
		assert.equal(loc.tabId, "tb-split");
		assert.equal(loc.tabNumber, "2");
		assert.equal(loc.paneId, "p-right");
		assert.equal(loc.paneName, "右屏");
		assert.equal(loc.terminalCount, 2);
	});
});
