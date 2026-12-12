import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { tr } from "../omomp-shared/i18n.ts";
import type { ResolvedEvidence } from "./brief.ts";
import type { AskOption, AskQuestion, Demo } from "./schema.ts";
import type { TimeoutPolicy } from "./timeout.ts";

/** The marker a T3 bridge decodes; everything after it is one JSON object. */
export const RPC_ASK_PREFIX = "omp-t3:ask:v1\n";

/** The select title: the marker, then `{title, message}` as JSON. */
export function encodeAskTitle(title: string, message: string): string {
	return RPC_ASK_PREFIX + JSON.stringify({ title, message });
}

/** T3 0.1.7 ignores `method: "cancel"`; its own dialog expiry clears the prompt, so it must fire after the ask decides. */
export const RPC_SELECT_EXPIRY_GRACE_MS = 2_000;
/** One newline-delimited RPC frame, including its newline (pi-coding-agent rpc-frame.ts). */
const MAX_RPC_FRAME_BYTES = 1024 * 1024;

function indent(lines: readonly string[], depth = 1): string[] {
	const pad = "  ".repeat(depth);
	return lines.map((line) => (line.length === 0 ? "" : pad + line));
}

function fieldLines(label: string, value: string): string[] {
	const [first = "", ...rest] = value.replace(/\r\n/g, "\n").trim().split("\n");
	return [first.length === 0 ? label : `${label} ${first}`, ...indent(rest)];
}

/** One demo as text: frames in order, or the file a host cannot animate. */
function demoLines(demo: Demo): string[] {
	switch (demo.kind) {
		case "file": {
			const caption = demo.caption === undefined ? [] : [tr(`caption: ${demo.caption}`, `说明：${demo.caption}`)];
			return [
				tr(`file: ${demo.path}`, `文件：${demo.path}`),
				...caption,
				tr("RPC cannot animate a file; open this path to watch it.", "RPC 无法播放动画文件；打开该路径查看。"),
			];
		}
		case "frames": {
			const lines = [tr(`${demo.frames.length} frames; RPC shows the frames as text.`, `${demo.frames.length} 帧；RPC 以文本展示各帧。`)];
			demo.frames.forEach((frame, index) => {
				lines.push(tr(`frame ${index + 1}:`, `第 ${index + 1} 帧：`));
				lines.push(...indent(frame.body.replace(/\r\n/g, "\n").trim().split("\n")));
				if (frame.caption !== undefined) lines.push(...indent([tr(`caption: ${frame.caption}`, `说明：${frame.caption}`)]));
			});
			return lines;
		}
	}
}

function optionLines(option: AskOption, index: number, recommended: boolean): string[] {
	const lines = [`${index + 1}. ${option.label}${recommended ? tr(" [recommended]", " [推荐]") : ""}`];
	if (option.description !== undefined) lines.push(...indent(fieldLines(tr("description:", "说明："), option.description)));
	lines.push(...indent(fieldLines(tr("tradeoff:", "取舍："), option.tradeoff)));
	if (option.holds_when !== undefined) lines.push(...indent(fieldLines(tr("holds when:", "成立条件："), option.holds_when)));
	if (option.cost !== undefined) lines.push(...indent(fieldLines(tr("cost:", "成本："), option.cost)));
	if (option.preview !== undefined) {
		lines.push(...indent([tr("preview:", "预览：")]));
		lines.push(...indent(option.preview.replace(/\r\n/g, "\n").trim().split("\n"), 2));
	}
	if (option.demo !== undefined) {
		lines.push(...indent([tr("demo:", "演示：")]));
		lines.push(...indent(demoLines(option.demo), 2));
	}
	return lines;
}

function evidenceLines(evidence: readonly ResolvedEvidence[]): string[] {
	const lines: string[] = [];
	evidence.forEach((entry, index) => {
		const head = `${index + 1}. `;
		const note = entry.note === undefined ? "" : tr(` (note: ${entry.note})`, `（注：${entry.note}）`);
		switch (entry.kind) {
			case "file":
				lines.push(`${head}${entry.path}:${entry.start}-${entry.end}${note}`);
				lines.push(...indent(entry.lines));
				break;
			case "text":
				lines.push(`${head}${entry.source}${tr(" (quoted by the model, not read from disk)", "（模型引用，未从磁盘读取核对）")}${note}`);
				lines.push(...indent(entry.lines));
				break;
			case "image":
				lines.push(`${head}${entry.path}${tr(" (image; open this path to view it)", "（图片；打开该路径查看）")}${note}`);
				break;
			case "binary":
				lines.push(`${head}${entry.path}${tr(" (not a text file)", "（不是文本文件）")}${note}`);
				break;
			case "directory":
				lines.push(`${head}${entry.path}${tr(" (directory)", "（目录）")}${note}`);
				break;
			case "unreadable":
				lines.push(`${head}${entry.path}${tr(`: unreadable — ${entry.error}`, `：无法读取 — ${entry.error}`)}${note}`);
				break;
		}
	});
	return lines;
}

/** Everything the model authored for one question, as the RPC select's message. */
export function askMessage(question: AskQuestion, evidence: readonly ResolvedEvidence[]): string {
	const blocks: string[][] = [
		question.question.replace(/\r\n/g, "\n").trim().split("\n"),
		[
			...fieldLines(tr("Where:", "现状："), question.brief.where),
			...fieldLines(tr("What:", "决定："), question.brief.what),
			...fieldLines(tr("How:", "后果："), question.brief.how),
		],
	];
	blocks.push([
		tr("Options:", "选项："),
		...question.options.flatMap((option, index) => optionLines(option, index, index === question.recommended)),
	]);
	if (evidence.length > 0) blocks.push([tr("Evidence:", "证据："), ...evidenceLines(evidence)]);
	const diagram = question.brief.diagram?.trim();
	if (diagram !== undefined && diagram.length > 0)
		blocks.push([tr("Diagram:", "图："), ...indent(diagram.replace(/\r\n/g, "\n").trim().split("\n"))]);
	const risks = (question.brief.risks ?? []).map((risk) => risk.trim()).filter((risk) => risk.length > 0);
	if (risks.length > 0) blocks.push([tr("Risks:", "风险："), ...risks.map((risk) => `- ${risk}`)]);
	if (question.brief.demo !== undefined) blocks.push([tr("Demo:", "演示："), ...demoLines(question.brief.demo)]);
	return blocks.map((block) => block.join("\n")).join("\n\n");
}

export type RpcAskSelect = ExtensionUIContext["select"];

export type Answer = { readonly kind: "option"; readonly index: number } | { readonly kind: "custom"; readonly text: string };

export interface RpcAskInput {
	readonly questions: readonly AskQuestion[];
	/** Resolved evidence per question, in the same order. */
	readonly evidence: readonly (readonly ResolvedEvidence[])[];
	readonly policy: TimeoutPolicy;
	/** Called once when a notifying countdown runs out; `due` is when the model takes over, if it does. */
	readonly notify: (due: Date | undefined) => void;
	readonly select: RpcAskSelect;
	readonly signal?: AbortSignal;
}

export type RpcAskOutcome =
	| { readonly kind: "answered"; readonly answers: readonly Answer[] }
	| { readonly kind: "cancelled" }
	| { readonly kind: "timeout"; readonly answers: readonly Answer[] }
	| { readonly kind: "invalid"; readonly problem: string }
	| { readonly kind: "error"; readonly error: unknown };

class RpcAborted extends Error {}

/** A promise that rejects once `signal` aborts; `dispose` removes the listener. */
function abortedSignal(signal: AbortSignal): { readonly promise: Promise<never>; readonly dispose: () => void } {
	if (signal.aborted) return { promise: Promise.reject(new RpcAborted()), dispose: () => {} };
	const aborted = Promise.withResolvers<never>();
	const listener = () => aborted.reject(new RpcAborted());
	signal.addEventListener("abort", listener, { once: true });
	return { promise: aborted.promise, dispose: () => signal.removeEventListener("abort", listener) };
}

/** The ask's own total decision time from presentation to withdrawal, when it decides. */
function decisionWindowMs(policy: TimeoutPolicy): number | undefined {
	if (policy.kind === "off") return undefined;
	if (policy.kind === "decide") return policy.idleMs;
	return policy.after.kind === "decide" ? policy.idleMs + policy.after.returnMs : undefined;
}

/**
 * Ask every question through `select`, in order. The first countdown starts when the first select
 * is presented and restarts after each answer; a notifying policy sends one notice, then decides
 * after its return window or keeps waiting. The select is withdrawn through its own signal when the
 * ask times out or the turn aborts. T3 0.1.7 ignores the resulting `method: "cancel"` frame, so the
 * dialog also carries a host expiry a little after the ask's own decision moment; that expiry is
 * what clears the prompt in T3.
 */
export async function askViaRpc(input: RpcAskInput): Promise<RpcAskOutcome> {
	const answers: Answer[] = [];
	const controller = new AbortController();
	let withdrawnBy: "timeout" | "external" | undefined;
	let idleTimer: Timer | undefined;
	let returnTimer: Timer | undefined;

	const clearTimers = (): void => {
		clearTimeout(idleTimer);
		clearTimeout(returnTimer);
		idleTimer = undefined;
		returnTimer = undefined;
	};
	const withdraw = (reason: "timeout" | "external"): void => {
		if (withdrawnBy !== undefined) return;
		withdrawnBy = reason;
		clearTimers();
		controller.abort();
	};
	const idleEnded = (): void => {
		idleTimer = undefined;
		const policy = input.policy;
		if (policy.kind === "off") return;
		if (policy.kind === "decide") {
			withdraw("timeout");
			return;
		}
		const at = new Date();
		const after = policy.after;
		const due = after.kind === "decide" ? new Date(at.getTime() + after.returnMs) : undefined;
		if (after.kind === "decide") returnTimer = setTimeout(() => withdraw("timeout"), after.returnMs);
		input.notify(due);
	};
	const startIdle = (): void => {
		clearTimers();
		if (input.policy.kind === "off" || withdrawnBy !== undefined) return;
		idleTimer = setTimeout(idleEnded, input.policy.idleMs);
	};
	const onExternalAbort = (): void => withdraw("external");

	const titles = input.questions.map((question, index) =>
		encodeAskTitle(question.header ?? question.id, askMessage(question, input.evidence[index] ?? [])),
	);
	const window = decisionWindowMs(input.policy);
	const expiry = window === undefined ? undefined : window + RPC_SELECT_EXPIRY_GRACE_MS;
	const timeout = expiry !== undefined && expiry <= 2_147_483_647 ? expiry : undefined;
	for (const [index, title] of titles.entries()) {
		const question = input.questions[index]!;
		const frame = JSON.stringify({
			type: "extension_ui_request",
			id: "0".repeat(32),
			method: "select",
			title,
			options: question.options.map((option) => option.label),
			timeout,
		});
		if (Buffer.byteLength(frame, "utf8") + 1 > MAX_RPC_FRAME_BYTES) {
			return {
				kind: "invalid",
				problem: tr(
					`question "${question.id}": the rendered select exceeds the ${MAX_RPC_FRAME_BYTES}-byte RPC frame limit; shorten its brief, evidence or previews and ask again`,
					`问题 "${question.id}"：渲染后的选择框超过 RPC 帧上限 ${MAX_RPC_FRAME_BYTES} 字节；请精简其 brief、证据或预览后重新提问`,
				),
			};
		}
	}
	const dialogOptions = { signal: controller.signal, timeout };

	if (input.signal?.aborted) withdraw("external");
	else input.signal?.addEventListener("abort", onExternalAbort, { once: true });
	try {
		for (const [index, question] of input.questions.entries()) {
			if (withdrawnBy !== undefined) break;
			startIdle();
			const options = question.options.map((option) => option.label);
			const pending = input.select(titles[index]!, options, dialogOptions);
			// The host may reject after the ask withdrew; the race already returned, so the rejection
			// must not surface as unhandled.
			void pending.catch(() => {});
			const abort = abortedSignal(controller.signal);
			let value: string | undefined;
			try {
				value = await Promise.race([pending, abort.promise]);
			} catch (error) {
				if (!(error instanceof RpcAborted)) return { kind: "error", error };
				break;
			} finally {
				abort.dispose();
			}
			clearTimers();
			if (withdrawnBy !== undefined) break;
			if (value === undefined) return { kind: "cancelled" };
			if (value.trim().length === 0) {
				return {
					kind: "invalid",
					problem: tr(
						`question "${question.id}": the RPC select returned an empty answer; pick one of the listed labels, type a custom answer, or cancel the dialog`,
						`问题 "${question.id}"：RPC select 返回了空回答；请选择列出的标签、输入自定义回答，或取消对话框`,
					),
				};
			}
			const picked = question.options.findIndex((option) => option.label === value);
			answers.push(picked === -1 ? { kind: "custom", text: value } : { kind: "option", index: picked });
		}
	} finally {
		clearTimers();
		input.signal?.removeEventListener("abort", onExternalAbort);
	}

	if (withdrawnBy === "timeout") return { kind: "timeout", answers };
	if (withdrawnBy === "external") return { kind: "cancelled" };
	return { kind: "answered", answers };
}
