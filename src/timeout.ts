import { tr } from "../omomp-shared/i18n.ts";

export const EXPIRY_VALUES = ["decide", "wait"] as const;
/** When the last countdown ends: hand the unanswered questions to the model, or keep waiting. */
export type Expiry = (typeof EXPIRY_VALUES)[number];

/** `notify.command` as configured; a project config may not run commands. */
export type CommandSetting = { readonly kind: "unset" } | { readonly kind: "set"; readonly command: string; readonly fromProject: boolean };

export interface TimeoutSettings {
	/** `timeout`: idle seconds before the first step; 0 turns timing off. */
	readonly timeoutSeconds: number;
	/** `returnTimeout`: seconds after a notification for the user to come back. */
	readonly returnSeconds: number;
	readonly onExpiry: Expiry;
	readonly terminal: boolean;
	readonly command: CommandSetting;
}

/** Where a timeout notification goes. */
export type Channel = { readonly kind: "terminal" } | { readonly kind: "command"; readonly command: string };

/** What the notified ask does once the return window ends. */
export type AfterNotice = { readonly kind: "decide"; readonly returnMs: number } | { readonly kind: "wait" };

export type TimeoutPolicy =
	| { readonly kind: "off" }
	/** Idle for `idleMs`: the unanswered questions go to the model. */
	| { readonly kind: "decide"; readonly idleMs: number }
	/** Idle for `idleMs`: notify through every channel, then `after`. */
	| { readonly kind: "notify"; readonly idleMs: number; readonly channels: readonly [Channel, ...Channel[]]; readonly after: AfterNotice };

export type PolicyProblem = { readonly kind: "project-command" };

export function policyProblemText(problem: PolicyProblem): string {
	switch (problem.kind) {
		case "project-command":
			return tr(
				"notify.command is ignored in a project config; set it through /settings → Plugins, omp plugin config set, or OMP_ASK_MORE_NOTIFY_COMMAND",
				"已忽略项目配置中的 notify.command；请通过 /settings → Plugins、omp plugin config set 或 OMP_ASK_MORE_NOTIFY_COMMAND 设置",
			);
	}
}

export interface ParsedPolicy {
	readonly policy: TimeoutPolicy;
	/** Settings that were set but not used, each with the reason. */
	readonly problems: readonly PolicyProblem[];
}

export function timeoutPolicy(settings: TimeoutSettings): ParsedPolicy {
	const problems: PolicyProblem[] = [];
	const channels: Channel[] = [];
	if (settings.terminal) channels.push({ kind: "terminal" });
	const command = settings.command;
	switch (command.kind) {
		case "unset":
			break;
		case "set":
			if (command.fromProject) {
				problems.push({ kind: "project-command" });
			} else {
				channels.push({ kind: "command", command: command.command });
			}
			break;
	}
	if (settings.timeoutSeconds === 0) return { policy: { kind: "off" }, problems };
	const idleMs = settings.timeoutSeconds * 1000;
	const [first, ...rest] = channels;
	if (first === undefined) {
		switch (settings.onExpiry) {
			case "decide":
				return { policy: { kind: "decide", idleMs }, problems };
			case "wait":
				return { policy: { kind: "off" }, problems };
		}
	}
	const after: AfterNotice =
		settings.onExpiry === "decide" ? { kind: "decide", returnMs: settings.returnSeconds * 1000 } : { kind: "wait" };
	return { policy: { kind: "notify", idleMs, channels: [first, ...rest], after }, problems };
}
