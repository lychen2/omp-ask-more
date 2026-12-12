import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AskToolDetails } from "@oh-my-pi/pi-coding-agent";
import { OTHER_LABEL } from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import { parseHtmlForm, spansText } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import type { Answer } from "./rpc-ask.ts";
import type { AskQuestion } from "./schema.ts";

const NO_ANSWER = "(no answer)";
const TIMED_OUT = "(timed out: the user did not answer; decide it yourself with your best judgment and say what you chose)";
const OTHER_PREFIX = `${OTHER_LABEL}: `;

export type LabelMap = ReadonlyMap<string, ReadonlyMap<string, string>>;

export type AfkSource = "defer" | "proxy" | "solver" | "subagent";

export type AskDetails = AskToolDetails | { readonly afk: AfkSource };

export function automaticResult(afk: AfkSource, text: string): AgentToolResult<AskDetails> {
	return { content: [{ type: "text", text }], details: { afk } };
}

export function automaticError(afk: AfkSource, text: string): AgentToolResult<AskDetails> {
	return { content: [{ type: "text", text }], details: { afk }, isError: true };
}

function shown(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function labelMap(html: string): LabelMap {
	const fields = new Map<string, Map<string, string>>();
	for (const field of parseHtmlForm(html).fields) {
		if (field.kind !== "choice") continue;
		fields.set(field.name, new Map(field.options.map((option) => [shown(spansText(option.label)), option.value])));
	}
	return fields;
}

function answerLine(id: string, answer: string | undefined, blank: string): string {
	if (answer === undefined || answer.length === 0) return `${id}: ${blank}`;
	if (answer.startsWith(OTHER_PREFIX)) return `${id}: ${JSON.stringify(answer.slice(OTHER_PREFIX.length))}`;
	return `${id}: ${answer}`;
}

export function answeredResult(
	questions: readonly AskQuestion[],
	labels: LabelMap,
	result: AgentToolResult<AskToolDetails>,
): AgentToolResult<AskToolDetails> {
	if (result.isError === true || result.details === undefined) return result;
	const answers = result.details.answers.map((answer) => ({
		...answer,
		answer: labels.get(answer.name)?.get(answer.answer) ?? answer.answer,
	}));
	const mappedNotes = result.details.notes?.map((note) => ({ ...note, option: typeof note.value === "string" ? note.value : note.option }));
	const details: AskToolDetails = { ...result.details, answers, ...(mappedNotes === undefined ? {} : { notes: mappedNotes }) };
	const byName = new Map(answers.map((answer) => [answer.name, answer.answer]));
	const blank = details.timedOut === true ? TIMED_OUT : NO_ANSWER;
	const lines = questions.map((question) => answerLine(question.id, byName.get(question.id), blank));
	const notes = (details.notes ?? []).map((note) => `- ${note.name}: ${note.option} — ${note.text.replace(/\s+/g, " ").trim()}`);
	const text = [`User answers:`, ...lines, ...(notes.length > 0 ? ["Option notes:", ...notes] : [])].join("\n");
	const [, ...rest] = result.content;
	return { ...result, content: [{ type: "text", text }, ...rest], details };
}

export function rpcResult(questions: readonly AskQuestion[], picks: readonly Answer[], status: "answered" | "timeout" | "cancelled") {
	const results = questions.map((question, index) => {
		const pick = picks[index];
		const picked = pick?.kind === "option" ? question.options[pick.index]?.label : undefined;
		return {
			id: question.id,
			question: question.question,
			options: question.options.map((option) => option.label),
			multi: false,
			selectedOptions: picked === undefined ? [] : [picked],
			...(pick?.kind === "custom" ? { customInput: pick.text } : {}),
		};
	});
	const answers = results.map(({ id, question, selectedOptions, customInput }) => ({
		name: id,
		question,
		answer: customInput === undefined ? (selectedOptions[0] ?? "") : `${OTHER_PREFIX}${customInput}`,
	}));
	const blank = status === "timeout" ? TIMED_OUT : status === "cancelled" ? "(cancelled)" : NO_ANSWER;
	const text = ["User answers:", ...answers.map(({ name, answer }) => answerLine(name, answer, blank))].join("\n");
	return {
		content: [{ type: "text", text }],
		// The native renderer reads answers. The ask-v1 bridge reads results.
		details: { answers, results, ...(status === "timeout" ? { timedOut: true } : {}) },
	} satisfies AgentToolResult<AskToolDetails & { results: typeof results }>;
}

export function rejectedResult(problems: readonly string[]): AgentToolResult<AskToolDetails> {
	return {
		content: [{ type: "text", text: `ask rejected:\n${problems.map((problem) => `- ${problem}`).join("\n")}` }],
		isError: true,
	};
}
