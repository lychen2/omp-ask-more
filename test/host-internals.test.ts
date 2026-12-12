import { describe, expect, test } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as piAi from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import * as modelResolver from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as pluginLoader from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import * as judgment from "@oh-my-pi/pi-coding-agent/judgment";
import * as agentLifecycle from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import * as agentRegistry from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as sessionHandle from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import * as transcriptMessages from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import * as taskDiscovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as taskExecutor from "@oh-my-pi/pi-coding-agent/task/executor";
import * as taskSettings from "@oh-my-pi/pi-coding-agent/task/settings";
import * as structuredSubagent from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import * as htmlFormData from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import * as htmlFormParse from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import * as toolErrors from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import * as piTui from "@oh-my-pi/pi-tui";
import * as tuiDriverSession from "@oh-my-pi/pi-tui/driver/session";
import * as textWidth from "@oh-my-pi/pi-tui/text/width";
import * as piUtils from "@oh-my-pi/pi-utils";
import * as mermaidAscii from "@oh-my-pi/pi-utils/mermaid-ascii";
import { describeProbeGaps, type MemberKind, probeMembers } from "../omomp-shared/host-probe.ts";

type Expected = Readonly<Record<string, MemberKind>>;

type Shape = "function" | "getter" | "missing" | `value:${string}`;

function gaps(owner: string, target: object, expected: Expected): string[] {
	const found = describeProbeGaps(owner, probeMembers(target, expected));
	return found === "" ? [] : [found];
}

function shapeOf(target: object, member: string): Shape {
	for (let owner: object | null = target; owner !== null; owner = Object.getPrototypeOf(owner)) {
		const descriptor = Object.getOwnPropertyDescriptor(owner, member);
		if (descriptor === undefined) continue;
		if (typeof descriptor.get === "function") return "getter";
		return typeof descriptor.value === "function" ? "function" : `value:${typeof descriptor.value}`;
	}
	return "missing";
}

function shapes(target: object, members: readonly string[]): Record<string, Shape> {
	return Object.fromEntries(members.map((member) => [member, shapeOf(target, member)]));
}

describe("host modules and singletons the plugin reaches past the extension API", () => {
	test("readability judge, session lookup and abort errors (index.ts, afk-arbiter.ts)", () => {
		expect([
			...gaps("pi-coding-agent/judgment", judgment, {
				journalJudgmentUsage: "function",
				resolveJudge: "function",
				sharedJudgmentCache: "function",
			}),
			...gaps("pi-coding-agent/registry/agent-registry", agentRegistry, { AgentRegistry: "function", MAIN_AGENT_ID: "string" }),
			...gaps("AgentRegistry", agentRegistry.AgentRegistry, { global: "function" }),
			...gaps("AgentRegistry.global()", agentRegistry.AgentRegistry.global(), { list: "function" }),
			...gaps("pi-coding-agent/session/agent-session-handle", sessionHandle, { isLocalAgentSession: "function" }),
			...gaps("pi-coding-agent/tools/tool-errors", toolErrors, { ToolAbortError: "function" }),
			...gaps("pi-ai", piAi, { completeSimple: "function" }),
		]).toEqual([]);
	});

	test("AFK advisor subagents (afk-advisor.ts)", () => {
		expect([
			...gaps("pi-coding-agent/registry/agent-lifecycle", agentLifecycle, { AgentLifecycleManager: "function" }),
			...gaps("AgentLifecycleManager", agentLifecycle.AgentLifecycleManager, { global: "function" }),
			...gaps("AgentLifecycleManager.global()", agentLifecycle.AgentLifecycleManager.global(), { release: "function" }),
			...gaps("pi-coding-agent/task/executor", taskExecutor, {
				runSubagentRunRequest: "function",
				runSubagentFollowUpTurn: "function",
				subagentRunRequest: "function",
			}),
			...gaps("pi-coding-agent/task/discovery", taskDiscovery, { discoverAgents: "function", getAgent: "function" }),
			...gaps("pi-coding-agent/task/settings", taskSettings, { cfgTaskAgentModelOverrides: "object", cfgTaskDisabledAgents: "object" }),
			...gaps("cfgTaskAgentModelOverrides", taskSettings.cfgTaskAgentModelOverrides, { get: "function" }),
			...gaps("cfgTaskDisabledAgents", taskSettings.cfgTaskDisabledAgents, { get: "function" }),
			...gaps("pi-coding-agent/task/structured-subagent", structuredSubagent, { renderSubagentUserPrompt: "function" }),
			...gaps("pi-coding-agent/config/model-resolver", modelResolver, {
				formatModelStringWithRouting: "function",
				resolveAgentModelSelection: "function",
			}),
			...gaps("pi-utils", piUtils, {
				Snowflake: "object",
				isRecord: "function",
				parseImageMetadata: "function",
				ptree: "object",
				sanitizeText: "function",
			}),
			...gaps("pi-utils.ptree", piUtils.ptree, { exec: "function" }),
			...gaps("Snowflake", piUtils.Snowflake, { next: "function" }),
		]).toEqual([]);
	});

	test("settings, form parsing, skill prompts and rendering (settings.ts, result.ts, skill-prompt.ts, form.ts, render.ts)", () => {
		expect([
			...gaps("pi-coding-agent/extensibility/plugins/loader", pluginLoader, { getPluginSettings: "function" }),
			...gaps("pi-coding-agent/tools/html-form/data", htmlFormData, { OTHER_LABEL: "string" }),
			...gaps("pi-coding-agent/tools/html-form/parse", htmlFormParse, { parseHtmlForm: "function", spansText: "function" }),
			...gaps("pi-coding-agent/session/transcript/messages", transcriptMessages, { SKILL_PROMPT_MESSAGE_TYPE: "string" }),
			...gaps("pi-tui", piTui, { jsx: "function", nativeRendering: "function" }),
			...gaps("pi-tui/driver/session", tuiDriverSession, { notifyTerminal: "function" }),
			...gaps("pi-tui/text/width", textWidth, { replaceTabs: "function" }),
			...gaps("pi-utils/mermaid-ascii", mermaidAscii, { renderMermaidAsciiSafe: "function" }),
		]).toEqual([]);
	});
});

describe("session and agent members read on the live main session", () => {
	test("AgentSession: judge, arbiter and advisors read the cost gate, registry, model, ids and job manager", () => {
		expect(
			shapes(AgentSession.prototype, [
				"costGate",
				"modelRegistry",
				"model",
				"sessionId",
				"asyncJobManager",
				"getAgentId",
				"getSpawnRootSessionId",
			]),
		).toEqual({
			costGate: "getter",
			modelRegistry: "getter",
			model: "getter",
			sessionId: "getter",
			asyncJobManager: "getter",
			getAgentId: "function",
			getSpawnRootSessionId: "function",
		});
	});

	test("Agent: the judge chain reads provider metadata and telemetry", () => {
		expect(shapes(new Agent(), ["metadataForProvider", "telemetry"])).toEqual({ metadataForProvider: "function", telemetry: "getter" });
	});

	test("session settings, model registry and cost gate: the arbiter's role binding, credentials and spend record", () => {
		expect({
			settings: shapes(Settings.prototype, ["getModelRole"]),
			registry: shapes(ModelRegistry.prototype, ["getApiKey", "resolver"]),
			costGate: shapes(CostGate.prototype, ["check", "record"]),
		}).toEqual({
			settings: { getModelRole: "function" },
			registry: { getApiKey: "function", resolver: "function" },
			costGate: { check: "function", record: "function" },
		});
	});
});

describe("a drifted host surface fails the probe", () => {
	test("a renamed singleton method and a dropped export are both reported with what was found", () => {
		const drifted = { release: undefined, releaseAgent: () => true };
		const moduleWithoutExport = { runSubagentRunRequest: () => undefined, subagentRunRequest: "renamed" };
		expect([
			...gaps("AgentLifecycleManager.global()", drifted, { release: "function" }),
			...gaps("pi-coding-agent/task/executor", moduleWithoutExport, {
				runSubagentRunRequest: "function",
				runSubagentFollowUpTurn: "function",
				subagentRunRequest: "function",
			}),
		]).toEqual([
			"AgentLifecycleManager.global().release: expected function, found undefined",
			"pi-coding-agent/task/executor.runSubagentFollowUpTurn: expected function, found undefined\npi-coding-agent/task/executor.subagentRunRequest: expected function, found string",
		]);
	});

	test("a getter turned into a plain field or removed is reported, not passed", () => {
		class Drifted {
			readonly costGate = { check: () => undefined };
			get telemetry() {
				return undefined;
			}
		}
		expect(shapes(Drifted.prototype, ["costGate", "telemetry", "metadataForProvider"])).toEqual({
			costGate: "missing",
			telemetry: "getter",
			metadataForProvider: "missing",
		});
		expect(shapeOf(new Drifted(), "costGate")).toBe("value:object");
	});
});
