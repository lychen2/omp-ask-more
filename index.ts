import type { AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { AskToolDetails, ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { journalJudgmentUsage, resolveJudge, sharedJudgmentCache } from "@oh-my-pi/pi-coding-agent/judgment";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type {} from "@oh-my-pi/pi-coding-agent/tools/context";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { tr } from "./omomp-shared/i18n.ts";
import { omompTool } from "./omomp-shared/tool-entry.ts";
import { openAdvisor } from "./src/afk-advisor.ts";
import { sessionArbiter } from "./src/afk-arbiter.ts";
import { type ForcedSolver, type ForcedSolverState, installForcedSolver } from "./src/afk-forced.ts";
import { type AfkGoal, installAfkGoal } from "./src/afk-goal.ts";
import { loadAskBundle, renderAskPrompt } from "./src/afk-prompt.ts";
import { AfkHumanRequired, type Discussion, proxyAsk } from "./src/afk-proxy.ts";
import { type AwayPolicy, type Route, routeOf } from "./src/afk-route.ts";
import { solveAsk, solverLabel } from "./src/afk-solver.ts";
import { subagentAnswer } from "./src/afk-subagent.ts";
import { resolveEvidence } from "./src/brief.ts";
import { DESCRIPTION, docTopics, registerAskTopics } from "./src/description.ts";
import { errorText } from "./src/errors.ts";
import { compileForm } from "./src/form.ts";
import { sendNotice } from "./src/notify.ts";
import { type Gate, gateUnlessRetry, type NoulJudge, readabilityGate } from "./src/readability.ts";
import { renderAskResult } from "./src/render.ts";
import { type AskDetails, answeredResult, automaticError, automaticResult, labelMap, rejectedResult, rpcResult } from "./src/result.ts";
import { askViaRpc } from "./src/rpc-ask.ts";
import { type AskParamsWire, type AskQuestion, parametersSchema, parseParams } from "./src/schema.ts";
import { readReadabilityJudge, readTimeoutSettings } from "./src/settings.ts";
import { withSkillAskRule } from "./src/skill-prompt.ts";
import { ensureTernPlugin, ternNotice } from "./src/tern-setup.ts";
import { policyProblemText, timeoutPolicy } from "./src/timeout.ts";

export interface AskBackends extends Discussion {
	judge(ctx: ExtensionContext): NoulJudge | undefined;
	subagent(ctx: ExtensionContext, prompt: string, signal: AbortSignal | undefined): Promise<string>;
}

function sessionJudge(ctx: ExtensionContext): NoulJudge | undefined {
	const session = AgentRegistry.global()
		.list()
		.find((ref) => ref.session != null && isLocalAgentSession(ref.session) && ref.session.sessionManager === ctx.sessionManager)?.session;
	if (session == null || !isLocalAgentSession(session)) return undefined;
	const chain = resolveJudge({
		settings: session.settings,
		registry: session.modelRegistry,
		sessionModel: session.model,
		sessionId: session.sessionId,
		metadataResolver: (provider) => session.agent.metadataForProvider(provider),
		purpose: "ask-readability",
		onUsage: journalJudgmentUsage(session.sessionManager),
		telemetry: session.agent.telemetry,
		cache: sharedJudgmentCache(),
		costGate: session.costGate,
	});
	return chain.primaryModel() === undefined ? undefined : chain;
}

const SESSION_BACKENDS: AskBackends = { judge: sessionJudge, openAdvisor, openArbiter: sessionArbiter, subagent: subagentAnswer };

function screen(
	backends: AskBackends,
	ctx: ExtensionContext,
	questions: readonly AskQuestion[],
	signal: AbortSignal | undefined,
): Promise<Gate> {
	return gateUnlessRetry(ctx.sessionManager.getBranch(), async () => {
		const warn = (message: string) => ctx.ui.notify?.(`ask-ng: ${message}`, "warning");
		let enabled: boolean;
		try {
			enabled = await readReadabilityJudge(ctx);
		} catch (error) {
			warn(errorText(error));
			return { kind: "pass" };
		}
		if (!enabled) return { kind: "pass" };
		const judge = backends.judge(ctx);
		return judge === undefined ? { kind: "pass" } : readabilityGate(judge, questions, signal, warn);
	});
}

const NOT_ANSWERED = "No answer or permission was given. Record this as a blocker and continue with other reachable work.";

function notAnswered(headline: string, reason: string | undefined): string {
	return reason === undefined ? `${headline} ${NOT_ANSWERED}` : `${headline} ${NOT_ANSWERED}\n\nReason: ${reason}`;
}

type SolverRoute = Extract<Route, { kind: "solver" }>;

function automaticText(header: string, answer: string): string {
	return `${header} The user did not answer; this reply is not the user's answer and grants no permission. Record each question it declines as a blocker and continue with other reachable work.\n\n${answer}`;
}

async function solverAsk(
	afk: AfkGoal,
	ctx: ExtensionContext,
	route: SolverRoute,
	askId: string,
	questions: readonly AskQuestion[],
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<AskDetails> | undefined,
): Promise<AgentToolResult<AskDetails>> {
	const label = solverLabel(route.endpoint.base);
	const objective = route.goal === undefined ? undefined : afk.objective(ctx, route.goal);
	const prompt = await renderAskPrompt(await loadAskBundle(questions, ctx.cwd), { cwd: ctx.cwd, objective });
	const solved = await solveAsk(
		route.endpoint,
		{ sessionId: ctx.sessionManager.getSessionId(), askId, cwd: ctx.cwd, objective, prompt },
		{ signal, onStatus: (message) => onUpdate?.(automaticResult("solver", `AFK solver ${label}: ${message}`)) },
	);
	switch (solved.kind) {
		case "answered":
			if (route.goal !== undefined && afk.active(ctx) === route.goal) afk.record(ctx, route.goal, questions, "solver", solved.answer);
			return automaticResult("solver", automaticText(`AFK solver answer from ${label}.`, solved.answer));
		case "cancelled":
			return automaticError("solver", notAnswered(`The AFK solver ${label} cancelled this ask.`, solved.reason));
		case "failed":
			return automaticError("solver", notAnswered(`The AFK solver ${label} failed.`, solved.error));
	}
}

async function subagentAsk(
	backends: AskBackends,
	afk: AfkGoal,
	ctx: ExtensionContext,
	goal: string,
	questions: readonly AskQuestion[],
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<AskDetails>> {
	const prompt = await renderAskPrompt(await loadAskBundle(questions, ctx.cwd), { cwd: ctx.cwd, objective: afk.objective(ctx, goal) });
	let answer: string;
	try {
		answer = await backends.subagent(ctx, prompt, signal);
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof ToolAbortError) throw error;
		return automaticError("subagent", notAnswered("The read-only AFK subagent failed.", errorText(error)));
	}
	if (afk.active(ctx) !== goal) throw new ToolAbortError("AFK goal ended while the subagent was answering");
	afk.record(ctx, goal, questions, "subagent", answer);
	return automaticResult("subagent", automaticText("AFK read-only subagent reply.", answer));
}

function deferredText(questions: readonly AskQuestion[]): string {
	return `AFK: The user has not seen or rejected these questions: ${questions.map((q) => q.id).join(", ")}. Do independent work first. If a decision is necessary, ask it again with the same decision id and options to open the user form. No answer or permission was given.`;
}

interface Routing {
	readonly backends: AskBackends;
	readonly afk: AfkGoal;
	readonly forced: ForcedSolverState;
}

async function ask(
	routing: Routing,
	ctx: ExtensionContext,
	askId: string,
	params: AskParamsWire,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<AskDetails> | undefined,
): Promise<AgentToolResult<AskDetails>> {
	const steering = ctx.toolContext?.toolCall?.steeringSignal;
	const forced = await routing.forced.current();
	const unattended = forced.kind === "ready" || routing.afk.active(ctx) !== undefined;
	if (steering === undefined || !unattended) return routeAsk(routing.backends, routing.afk, forced, ctx, askId, params, signal, onUpdate);
	const user = new AbortController();
	const onSteer = () => {
		if (steering.reason === "user") user.abort(new ToolAbortError("Ask interrupted by message"));
	};
	if (steering.aborted) onSteer();
	else steering.addEventListener("abort", onSteer, { once: true });
	try {
		const until = signal ? AbortSignal.any([signal, user.signal]) : user.signal;
		until.throwIfAborted();
		return await routeAsk(routing.backends, routing.afk, forced, ctx, askId, params, until, onUpdate);
	} finally {
		steering.removeEventListener("abort", onSteer);
	}
}

async function routeAsk(
	backends: AskBackends,
	afk: AfkGoal,
	forced: ForcedSolver,
	ctx: ExtensionContext,
	askId: string,
	params: AskParamsWire,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<AskDetails> | undefined,
): Promise<AgentToolResult<AskDetails>> {
	const checked = parseParams(params);
	if (!checked.ok) return rejectedResult(checked.problems);
	const questions = checked.questions;
	const route = await routeOf(forced, afk.active(ctx), ctx);
	signal?.throwIfAborted();
	switch (route.kind) {
		case "refused":
			return automaticError("solver", notAnswered("This ask was not sent to an AFK solver.", route.message));
		case "solver":
			return solverAsk(afk, ctx, route, askId, questions, signal, onUpdate);
		case "subagent":
			if (afk.active(ctx) !== route.goal) throw new ToolAbortError("AFK goal is no longer active");
			return subagentAsk(backends, afk, ctx, route.goal, questions, signal);
		case "away":
			return humanAsk(backends, afk, ctx, questions, route.away, signal, onUpdate);
		case "human":
			return humanAsk(backends, afk, ctx, questions, undefined, signal, onUpdate);
	}
}

async function askRpc(
	ctx: ExtensionContext,
	questions: readonly AskQuestion[],
	postponed: readonly AskQuestion[],
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<AskDetails>> {
	const warn = (message: string) => ctx.ui.notify?.(`ask-ng: ${message}`, "warning");
	try {
		const { policy, problems } = timeoutPolicy(await readTimeoutSettings(ctx));
		for (const problem of problems) warn(policyProblemText(problem));
		const evidence = await Promise.all(questions.map((question) => resolveEvidence(question.brief.evidence, ctx.cwd)));
		const outcome = await askViaRpc({
			questions,
			evidence,
			policy,
			select: ctx.ui.select.bind(ctx.ui),
			signal,
			notify: (due) => {
				if (policy.kind !== "notify") return;
				const first = questions[0];
				const title =
					questions.length === 1 && first !== undefined
						? (first.header ?? first.id)
						: tr(`${questions.length} decisions`, `${questions.length} 项决定`);
				try {
					sendNotice(policy.channels, { title, questions: questions.length, cwd: ctx.cwd, due }, warn);
				} catch (error) {
					warn(errorText(error));
				}
			},
		});
		switch (outcome.kind) {
			case "answered":
			case "timeout": {
				const human = rpcResult(questions, outcome.answers, outcome.kind);
				if (postponed.length === 0) return human;
				return { ...human, content: [...human.content, { type: "text", text: deferredText(postponed) }] };
			}
			case "cancelled": {
				const result = rpcResult(questions, [], "cancelled");
				ctx.abort();
				return result;
			}
			case "invalid":
				return rejectedResult([outcome.problem]);
			case "error":
				throw outcome.error;
		}
	} catch (error) {
		const detail = errorText(error);
		warn(`${tr("the RPC select failed", "RPC select 失败")}: ${detail}`);
		return rejectedResult([`ask could not present its RPC select: ${detail}`]);
	}
}

async function humanAsk(
	backends: AskBackends,
	afk: AfkGoal,
	ctx: ExtensionContext,
	questions: readonly AskQuestion[],
	away: AwayPolicy | undefined,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<AskDetails> | undefined,
): Promise<AgentToolResult<AskDetails>> {
	const rpc = ctx.hasUI && ctx.mode === "rpc" && process.env.OMPT3_RPC_PRESENTATION === "ask-v1";
	const invoke = ctx.invokeTool;
	if (!rpc && invoke === undefined) return rejectedResult(["ask needs an interactive session, and this session cannot prompt the user"]);

	const gate = await screen(backends, ctx, questions, signal);
	switch (gate.kind) {
		case "pass":
			break;
		case "reject":
			return rejectedResult(gate.problems);
		case "cancelled":
			throw new ToolAbortError("Ask input was cancelled");
	}

	let humanQuestions = questions;
	let postponed: readonly AskQuestion[] = [];
	if (away !== undefined) {
		const token = away.goal;
		signal?.throwIfAborted();
		if (afk.active(ctx) !== token) throw new ToolAbortError("AFK goal is no longer active");
		switch (away.policy) {
			case "defer": {
				const repeated: AskQuestion[] = [];
				const first: AskQuestion[] = [];
				for (const question of questions) (afk.deferred(ctx, token, question) ? repeated : first).push(question);
				if (first.length > 0) {
					afk.record(ctx, token, first, "defer", "");
					if (repeated.length === 0) return automaticResult("defer", deferredText(first));
					humanQuestions = repeated;
					postponed = first;
				}
				break;
			}
			case "proxy":
				try {
					const text = await proxyAsk(ctx, backends, questions, signal);
					signal?.throwIfAborted();
					if (afk.active(ctx) !== token) throw new ToolAbortError("AFK goal ended during discussion");
					afk.record(ctx, token, questions, "proxy", text);
					return automaticResult("proxy", text);
				} catch (error) {
					signal?.throwIfAborted();
					if (!(error instanceof AfkHumanRequired)) throw error;
					if (afk.active(ctx) !== token) throw new ToolAbortError("AFK goal ended during discussion");
					ctx.ui.notify(tr("This decision needs your input.", "这个决定需要你本人回答。"), "info");
				}
				break;
		}
	}

	if (rpc) return askRpc(ctx, humanQuestions, postponed, signal);
	if (invoke === undefined) return rejectedResult(["ask needs an interactive session, and this session cannot prompt the user"]);

	const bundle = await loadAskBundle(humanQuestions, ctx.cwd);
	const html = compileForm(humanQuestions, bundle.evidence, bundle.demos);
	const result = await invoke<AskToolDetails>({ html }, { signal, onUpdate });
	const human = answeredResult(humanQuestions, labelMap(html), result);
	if (postponed.length === 0) return human;
	return { ...human, content: [...human.content, { type: "text", text: deferredText(postponed) }] };
}

export function installAsk(pi: ExtensionAPI, backends: AskBackends): void {
	registerAskTopics();
	const routing: Routing = { backends, afk: installAfkGoal(pi), forced: installForcedSolver(pi) };
	const tool = {
		name: "ask",
		label: tr("Ask", "询问"),
		description: DESCRIPTION,
		docTopics,
		parameters: parametersSchema,
		approval: "read",
		concurrency: "exclusive",
		strict: true,
		loadMode: "essential",
		execute: (toolCallId, params, signal, onUpdate, ctx) => ask(routing, ctx, toolCallId, params, signal, onUpdate),
		renderResult: (result, options, _theme, args) => renderAskResult(result, options, args),
		mergeCallAndResult: true,
	} satisfies ToolDefinition<typeof parametersSchema, AskDetails> & {
		docTopics(): Readonly<Record<string, string>>;
		concurrency: "exclusive";
		mergeCallAndResult: true;
	};
	pi.registerTool(omompTool(tool));
	// CACHE-PREFIX-EXEMPT(context-mutation): appends the fixed SKILL_ASK_RULE once to each user skill prompt, so every request carries the same bytes
	pi.on("context", (event) => {
		if (!pi.getActiveTools().includes("ask")) return undefined;
		const messages = withSkillAskRule(event.messages);
		return messages === undefined ? undefined : { messages };
	});
}

export default function askNg(pi: ExtensionAPI): void {
	installAsk(pi, SESSION_BACKENDS);
	const tern = ensureTernPlugin();
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const notice = ternNotice(await tern);
		if (notice !== null) ctx.ui.notify(notice.text, notice.level);
	});
}
