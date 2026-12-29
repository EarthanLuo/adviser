import type { ExtensionContext, TurnEndEvent, TurnEndEventResult } from "@earendil-works/pi-coding-agent";
import { advisorMessage, kindLabel, type Ask } from "./calls.ts";
import { buildErrorQuestion, buildFinalReviewQuestion, buildProgressQuestion } from "./prompts.ts";
import { contentText, getLastUserRequest } from "./transcript.ts";
import type { AdvisorConfig, AutoEvidence, AutoKind, AutoState } from "./types.ts";

export function newRun(): AutoState {
	return { turns: 0, calls: 0, errors: 0, errorReviewed: false, finalReviewed: false };
}

/** Pure, replayable selection. Reserve at most one attempt before any asynchronous work. */
export function decideAuto({ before, turn, policy }: AutoEvidence): { state: AutoState; kind?: AutoKind } {
	const state = { ...before };
	if (!policy.enabled) return { state };
	state.turns++;
	state.errors = turn.failures ? before.errors + turn.failures : 0;
	if (!turn.failures) state.errorReviewed = false;
	if (turn.advisorUsed || state.calls >= policy.maxCallsPerRun) return { state };
	let kind: AutoKind | undefined;
	if (policy.toolErrorThreshold > 0 && state.errors >= policy.toolErrorThreshold && !state.errorReviewed) {
		state.errorReviewed = true;
		kind = "auto-error";
	} else if (turn.final) {
		if (policy.reviewFinalAnswer && !state.finalReviewed) {
			state.finalReviewed = true;
			kind = "auto-final";
		}
	} else if (policy.everyNTurns > 0 && state.turns % policy.everyNTurns === 0) {
		kind = "auto-progress";
	}
	if (kind) state.calls++;
	return { state, kind };
}

const instructions: Record<AutoKind, string> = {
	"auto-error": "Use this guidance to fix the failing calls. Do not repeat the same failing approach.",
	"auto-final": "Address these points and respond again. Continue working if the answer was incomplete.",
	"auto-progress": "Take this advice into account and continue the task.",
};

/** Per user run only. History navigation never replays a trigger. */
export class AutoAdvisor {
	private state = newRun();
	private seen = new Set<string>();
	private warned = false;
	private readonly ask: Ask;

	constructor(deps: { callAdvisor: Ask }) {
		this.ask = deps.callAdvisor;
	}

	resetRun(): void {
		this.state = newRun();
		this.seen = new Set();
		this.warned = false;
	}

	async onTurnEnd(event: TurnEndEvent, ctx: ExtensionContext, cfg: AdvisorConfig): Promise<TurnEndEventResult | undefined> {
		if (event.outcome !== "completed" || event.message.role !== "assistant" || ctx.signal?.aborted || !cfg.auto.enabled) return;
		const run = this.seen;
		if (run.has(event.messageEntryId)) return;
		run.add(event.messageEntryId);
		const failed = event.toolResults.filter((item) => item.isError && item.toolName !== "ask_advisor");
		const final = event.message.stopReason === "stop" &&
			event.toolResults.length === 0 && !event.message.content.some((part) => part.type === "toolCall");
		// A preceding turn_end handler can replace or remove the final answer via context_edit.
		const projected = final ? event.context.contextEntries.find((item) => item.sourceEntry.id === event.messageEntryId) : undefined;
		const response = projected?.messages.find((message) => message.role === "assistant");
		if (final && !response) return;
		const evidence: AutoEvidence = {
			before: this.state,
			turn: { failures: failed.length, final, advisorUsed: event.toolResults.some((item) => item.toolName === "ask_advisor") },
			policy: cfg.auto,
		};
		const decision = decideAuto(evidence);
		this.state = decision.state;
		const kind = decision.kind;
		if (!kind) return;
		try {
			const conversation = event.context.contextMessages;
			const question = kind === "auto-error" ? buildErrorQuestion(failed)
				: kind === "auto-final" ? buildFinalReviewQuestion(getLastUserRequest(conversation), contentText(response?.content))
				: buildProgressQuestion();
			const attempt = await this.ask(ctx, cfg, { kind, question, conversation, auto: evidence });
			if (run !== this.seen || ctx.signal?.aborted || attempt.record.outcome === "aborted") return;
			if (attempt.error) throw attempt.error;
			if (attempt.record.outcome === "ok-suppressed") return;
			return {
				entries: [...event.entries, advisorMessage(attempt, `[Advisor — ${kindLabel(kind)}]`, instructions[kind])],
				...(event.toolResults.length === 0 ? { continue: true } : {}),
			};
		} catch {
			if (run !== this.seen || this.warned || !ctx.hasUI) return;
			this.warned = true;
			ctx.ui.notify("Auto advisor skipped. Check the advisor model and call history.", "warning");
		}
	}
}
