import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type AskBackends, installAsk } from "../index.ts";
import type { ResolvedEvidence } from "../src/brief.ts";
import { compileForm } from "../src/form.ts";
import { rpcResult } from "../src/result.ts";
import { askMessage, askViaRpc, encodeAskTitle, RPC_ASK_PREFIX, RPC_SELECT_EXPIRY_GRACE_MS } from "../src/rpc-ask.ts";
import { type AskQuestion, parseParams } from "../src/schema.ts";
import { readTimeoutSettings, SettingsError } from "../src/settings.ts";
import { policyProblemText, type TimeoutSettings, timeoutPolicy } from "../src/timeout.ts";

const retry: AskQuestion = {
	id: "retry",
	header: "Retry policy",
	question: "How should failed requests retry?",
	brief: {
		where: "src/retry.ts retries immediately.",
		what: "Choose a retry policy.",
		how: "Backoff requires a migration; fixed retries keep double-writing.",
		diagram: "flowchart LR\n  req --> retry",
		risks: ["Retries can hide outages"],
		evidence: [],
		demo: { kind: "frames", frames: [{ body: "attempt 1 -> 500", caption: "initial" }, { body: "attempt 2 -> 200" }] },
	},
	options: [
		{
			label: "Exponential backoff",
			description: "Wait longer after each failure",
			tradeoff: "safe, needs a migration",
			cost: "1 table",
			preview: "```ts\nbackoff(attempt)\n```",
			demo: { kind: "file", path: "docs/backoff.mp4", caption: "backoff curve" },
		},
		{
			label: "Fixed 3 tries",
			tradeoff: "no migration, may double-write",
			holds_when: "writes are idempotent",
		},
	],
	recommended: 0,
};

const cache: AskQuestion = {
	id: "cache",
	question: "Which cache policy should the client use?",
	brief: {
		where: "Cache entries never expire.",
		what: "Choose expiry strategy.",
		how: "TTL is simple; invalidation is exact.",
		evidence: [],
	},
	options: [
		{ label: "TTL 60s", tradeoff: "simple" },
		{ label: "Invalidate", tradeoff: "exact" },
	],
};

let savedLang: string | undefined;
let savedMoreEnv: string | undefined;
let savedNgEnv: string | undefined;
let savedRpcPresentation: string | undefined;

function restoreEnv(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

beforeEach(() => {
	savedLang = process.env.OMOMP_LANG;
	savedMoreEnv = process.env.OMP_ASK_MORE_NOTIFY_COMMAND;
	savedNgEnv = process.env.OMP_ASK_NG_NOTIFY_COMMAND;
	savedRpcPresentation = process.env.OMPT3_RPC_PRESENTATION;
	process.env.OMOMP_LANG = "en";
	delete process.env.OMP_ASK_MORE_NOTIFY_COMMAND;
	delete process.env.OMP_ASK_NG_NOTIFY_COMMAND;
	delete process.env.OMPT3_RPC_PRESENTATION;
});

afterEach(() => {
	restoreEnv("OMOMP_LANG", savedLang);
	restoreEnv("OMP_ASK_MORE_NOTIFY_COMMAND", savedMoreEnv);
	restoreEnv("OMP_ASK_NG_NOTIFY_COMMAND", savedNgEnv);
	restoreEnv("OMPT3_RPC_PRESENTATION", savedRpcPresentation);
});

describe("timeoutPolicy", () => {
	const base: TimeoutSettings = {
		timeoutSeconds: 60,
		returnSeconds: 30,
		onExpiry: "decide",
		terminal: true,
		command: { kind: "unset" },
	};

	it("returns off when timeoutSeconds is 0", () => {
		expect(timeoutPolicy({ ...base, timeoutSeconds: 0 })).toEqual({ policy: { kind: "off" }, problems: [] });
	});

	it("decides directly when no notification channels are enabled", () => {
		expect(timeoutPolicy({ ...base, terminal: false })).toEqual({
			policy: { kind: "decide", idleMs: 60_000 },
			problems: [],
		});
		expect(timeoutPolicy({ ...base, terminal: false, onExpiry: "wait" })).toEqual({
			policy: { kind: "off" },
			problems: [],
		});
	});

	it("notifies and then decides or waits when channels are configured", () => {
		expect(timeoutPolicy({ ...base, command: { kind: "set", command: "notify-send hi", fromProject: false } })).toEqual({
			policy: {
				kind: "notify",
				idleMs: 60_000,
				channels: [{ kind: "terminal" }, { kind: "command", command: "notify-send hi" }],
				after: { kind: "decide", returnMs: 30_000 },
			},
			problems: [],
		});
		expect(timeoutPolicy({ ...base, onExpiry: "wait" })).toEqual({
			policy: {
				kind: "notify",
				idleMs: 60_000,
				channels: [{ kind: "terminal" }],
				after: { kind: "wait" },
			},
			problems: [],
		});
	});

	it("ignores project-sourced notify.command and reports a problem", () => {
		const parsed = timeoutPolicy({
			...base,
			terminal: false,
			command: { kind: "set", command: "echo pwn", fromProject: true },
		});
		expect(parsed.policy).toEqual({ kind: "decide", idleMs: 60_000 });
		expect(parsed.problems).toEqual([{ kind: "project-command" }]);
		expect(policyProblemText(parsed.problems[0]!)).toContain("project config");
	});
});

describe("readTimeoutSettings", () => {
	async function makeProject(settings: Record<string, unknown>): Promise<string> {
		const cwd = await mkdtemp("/tmp/omp-ask-ng-rpc-settings-");
		await mkdir(join(cwd, ".omp"));
		await Bun.write(join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({ settings: { "omp-ask-ng": settings } }));
		return cwd;
	}

	it("reads defaults and valid overrides, and marks project notify.command untrusted", async () => {
		const cwd = await makeProject({});
		expect(await readTimeoutSettings({ cwd })).toEqual({
			timeoutSeconds: 1800,
			returnSeconds: 1200,
			onExpiry: "decide",
			terminal: true,
			command: { kind: "unset" },
		});

		const projectCmd = await makeProject({
			timeout: 120,
			returnTimeout: 45,
			onExpiry: "wait",
			"notify.terminal": false,
			"notify.command": "echo alert",
		});
		expect(await readTimeoutSettings({ cwd: projectCmd })).toEqual({
			timeoutSeconds: 120,
			returnSeconds: 45,
			onExpiry: "wait",
			terminal: false,
			command: { kind: "set", command: "echo alert", fromProject: true },
		});

		process.env.OMP_ASK_MORE_NOTIFY_COMMAND = "echo trusted";
		expect((await readTimeoutSettings({ cwd: projectCmd })).command).toEqual({
			kind: "set",
			command: "echo trusted",
			fromProject: false,
		});
	});

	it("rejects invalid timeout settings with SettingsError", async () => {
		await expect(readTimeoutSettings({ cwd: await makeProject({ timeout: -1 }) })).rejects.toBeInstanceOf(SettingsError);
		await expect(readTimeoutSettings({ cwd: await makeProject({ onExpiry: "cancel" }) })).rejects.toBeInstanceOf(SettingsError);
		await expect(readTimeoutSettings({ cwd: await makeProject({ "notify.terminal": "yes" }) })).rejects.toBeInstanceOf(SettingsError);
	});
});

describe("askMessage, encodeAskTitle and preview schema", () => {
	it("parses option.preview and renders it in both HTML form and RPC message", () => {
		const checked = parseParams({
			questions: [
				{
					id: "retry",
					question: "How?",
					brief: { where: "here", what: "policy", how: "diff" },
					options: [
						{ label: "A", tradeoff: "t1", preview: "```ts\nconst a = 1;\n```" },
						{ label: "B", tradeoff: "t2" },
					],
				},
			],
		});
		expect(checked.ok).toBe(true);
		if (!checked.ok) return;
		expect(checked.questions[0]!.options[0]!.preview).toBe("```ts\nconst a = 1;\n```");
		expect(compileForm(checked.questions, [[]], [{ options: [] }])).toContain("A: preview");
	});

	it("encodes brief, all evidence kinds, option previews, demos, diagram and risks", () => {
		const evidence: ResolvedEvidence[] = [
			{ kind: "file", path: "src/retry.ts", start: 10, end: 11, lines: ["while (true) {", "  retry();"], note: "loop" },
			{ kind: "text", source: "logs", lines: ["500 error"] },
			{ kind: "image", path: "shots/ui.png", src: "/tmp/ui.png", note: "before" },
			{ kind: "binary", path: "bin/app" },
			{ kind: "directory", path: "src" },
			{ kind: "unreadable", path: "missing.ts", error: "file not found" },
		];
		const message = askMessage(retry, evidence);
		for (const expected of [
			"Where: src/retry.ts retries immediately.",
			"1. Exponential backoff [recommended]",
			"preview:",
			"backoff(attempt)",
			"file: docs/backoff.mp4",
			"src/retry.ts:10-11 (note: loop)",
			"shots/ui.png (image; open this path to view it) (note: before)",
			"bin/app (not a text file)",
			"src (directory)",
			"missing.ts: unreadable — file not found",
			"Diagram:",
			"Risks:",
			"2 frames; RPC shows the frames as text.",
		]) {
			expect(message).toContain(expected);
		}
		const encoded = encodeAskTitle("Retry policy", message);
		expect(encoded.startsWith(RPC_ASK_PREFIX)).toBe(true);
		expect(JSON.parse(encoded.slice(RPC_ASK_PREFIX.length))).toEqual({ title: "Retry policy", message });
	});
});

describe("askViaRpc and rpcResult", () => {
	it("collects option and custom answers across multiple questions", async () => {
		const replies = ["Exponential backoff", "Custom TTL 5m"];
		const calls: { title: string; options: readonly unknown[]; timeout: number | undefined }[] = [];
		const outcome = await askViaRpc({
			questions: [retry, cache],
			evidence: [[], []],
			policy: { kind: "decide", idleMs: 5_000 },
			notify: () => {},
			select: async (title, options, dialogOptions) => {
				calls.push({ title, options, timeout: dialogOptions?.timeout });
				return replies.shift();
			},
		});
		expect(outcome).toEqual({
			kind: "answered",
			answers: [
				{ kind: "option", index: 0 },
				{ kind: "custom", text: "Custom TTL 5m" },
			],
		});
		expect(calls[0]?.timeout).toBe(5_000 + RPC_SELECT_EXPIRY_GRACE_MS);

		if (outcome.kind !== "answered") return;
		const result = rpcResult([retry, cache], outcome.answers, "answered");
		expect(result.content).toEqual([{ type: "text", text: 'User answers:\nretry: Exponential backoff\ncache: "Custom TTL 5m"' }]);
		expect(result.details.answers).toEqual([
			{ name: "retry", question: retry.question, answer: "Exponential backoff" },
			{ name: "cache", question: cache.question, answer: "Other: Custom TTL 5m" },
		]);
		expect(result.details.results).toEqual([
			{
				id: "retry",
				question: retry.question,
				options: ["Exponential backoff", "Fixed 3 tries"],
				multi: false,
				selectedOptions: ["Exponential backoff"],
			},
			{
				id: "cache",
				question: cache.question,
				options: ["TTL 60s", "Invalidate"],
				multi: false,
				selectedOptions: [],
				customInput: "Custom TTL 5m",
			},
		]);
	});

	it("notifies and preserves partial answers when timing out on a later question", async () => {
		let notifiedDue: Date | undefined;
		let callCount = 0;
		const outcome = await askViaRpc({
			questions: [retry, cache],
			evidence: [[], []],
			policy: {
				kind: "notify",
				idleMs: 15,
				channels: [{ kind: "terminal" }],
				after: { kind: "decide", returnMs: 25 },
			},
			notify: (due) => {
				notifiedDue = due;
			},
			select: async (_title, _options, dialogOptions) => {
				callCount++;
				if (callCount === 1) return "Fixed 3 tries";
				return new Promise<string | undefined>((_resolve, reject) => {
					dialogOptions?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				});
			},
		});
		expect(notifiedDue).toBeInstanceOf(Date);
		expect(outcome).toEqual({ kind: "timeout", answers: [{ kind: "option", index: 1 }] });
		if (outcome.kind !== "timeout") return;
		const result = rpcResult([retry, cache], outcome.answers, "timeout");
		expect(result.details.timedOut).toBe(true);
		expect(result.content[0]?.type === "text" && result.content[0].text).toContain("retry: Fixed 3 tries");
		expect(result.content[0]?.type === "text" && result.content[0].text).toContain("cache: (timed out:");
	});

	it("returns cancelled on undefined selection or external abort, and invalid on blank answer", async () => {
		expect(
			await askViaRpc({
				questions: [cache],
				evidence: [[]],
				policy: { kind: "off" },
				notify: () => {},
				select: async () => undefined,
			}),
		).toEqual({ kind: "cancelled" });

		const cancelled = rpcResult([cache], [], "cancelled");
		expect(cancelled.content).toEqual([{ type: "text", text: "User answers:\ncache: (cancelled)" }]);

		const external = new AbortController();
		external.abort();
		expect(
			await askViaRpc({
				questions: [cache],
				evidence: [[]],
				policy: { kind: "off" },
				notify: () => {},
				signal: external.signal,
				select: async () => "TTL 60s",
			}),
		).toEqual({ kind: "cancelled" });

		const blank = await askViaRpc({
			questions: [cache],
			evidence: [[]],
			policy: { kind: "off" },
			notify: () => {},
			select: async () => "   ",
		});
		expect(blank.kind).toBe("invalid");
	});
});

describe("installAsk T3 RPC routing", () => {
	const backends: AskBackends = {
		judge: () => undefined,
		openAdvisor: async () => {
			throw new Error("unused");
		},
		openArbiter: async () => {
			throw new Error("unused");
		},
		subagent: async () => {
			throw new Error("unused");
		},
	};

	function registerAskTool() {
		let registered: ToolDefinition | undefined;
		const pi = {
			registerTool: (tool: ToolDefinition) => {
				registered = tool;
			},
			registerCommand: () => {},
			registerFlag: () => {},
			getFlag: () => undefined,
			on: () => {},
			getActiveTools: () => ["ask"],
			appendEntry: () => {},
			sendMessage: () => {},
			sendUserMessage: async () => {},
		} as unknown as ExtensionAPI;
		installAsk(pi, backends);
		if (registered === undefined) throw new Error("expected ask tool to be registered");
		return registered;
	}

	async function rpcContext(select: ExtensionContext["ui"]["select"], onAbort: () => void): Promise<ExtensionContext> {
		const cwd = await mkdtemp("/tmp/omp-ask-ng-rpc-e2e-");
		await mkdir(join(cwd, ".omp"));
		await Bun.write(join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({ settings: { "omp-ask-ng": { timeout: 0 } } }));
		const ui = createNoOpUIContext(() => false);
		ui.select = select;
		return {
			cwd,
			hasUI: true,
			mode: "rpc",
			ui,
			sessionManager: SessionManager.inMemory(cwd),
			abort: onAbort,
		} as unknown as ExtensionContext;
	}

	const sampleCall = {
		questions: [
			{
				id: "cache",
				question: "Which cache policy should the client use?",
				brief: { where: "Cache never expires.", what: "Choose expiry.", how: "TTL is simple." },
				options: [
					{ label: "TTL 60s", tradeoff: "simple" },
					{ label: "Invalidate", tradeoff: "exact" },
				],
			},
		],
	};

	it("routes through ctx.ui.select without ctx.invokeTool when OMPT3_RPC_PRESENTATION=ask-v1", async () => {
		process.env.OMPT3_RPC_PRESENTATION = "ask-v1";
		const tool = registerAskTool();
		const seenTitles: string[] = [];
		let aborted = false;
		const ctx = await rpcContext(
			async (title) => {
				seenTitles.push(title);
				return "TTL 60s";
			},
			() => {
				aborted = true;
			},
		);
		const result = await tool.execute("call-rpc-1", sampleCall, undefined, undefined, ctx);
		expect(aborted).toBe(false);
		expect(seenTitles).toHaveLength(1);
		expect(seenTitles[0]?.startsWith(RPC_ASK_PREFIX)).toBe(true);
		expect(result.content).toEqual([{ type: "text", text: "User answers:\ncache: TTL 60s" }]);
		expect(result.details).toMatchObject({
			answers: [{ name: "cache", question: "Which cache policy should the client use?", answer: "TTL 60s" }],
			results: [{ id: "cache", selectedOptions: ["TTL 60s"] }],
		});
	});

	it("aborts the turn and returns cancelled when the T3 user cancels", async () => {
		process.env.OMPT3_RPC_PRESENTATION = "ask-v1";
		const tool = registerAskTool();
		let aborted = false;
		const ctx = await rpcContext(
			async () => undefined,
			() => {
				aborted = true;
			},
		);
		const result = await tool.execute("call-rpc-2", sampleCall, undefined, undefined, ctx);
		expect(aborted).toBe(true);
		expect(result.content).toEqual([{ type: "text", text: "User answers:\ncache: (cancelled)" }]);
	});

	it("rejects without ctx.invokeTool when OMPT3_RPC_PRESENTATION is unset", async () => {
		const tool = registerAskTool();
		const ctx = await rpcContext(
			async () => "TTL 60s",
			() => {},
		);
		const result = await tool.execute("call-rpc-3", sampleCall, undefined, undefined, ctx);
		expect(result.isError).toBe(true);
		expect(result.content[0]?.type === "text" && result.content[0].text).toContain("ask needs an interactive session");
	});
});
