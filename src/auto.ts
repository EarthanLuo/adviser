import { kindLabel } from "./calls.ts";
import { buildErrorQuestion, buildFinalReviewQuestion, buildProgressQuestion } from "./prompts.ts";
import { buildTranscript, contentText, getLastUserRequest, messageHasToolCalls } from "./transcript.ts";
import type { AdvisorCallAttempt, AdvisorCallRecord, AdvisorConfig, AdvisorKind, AdvisorMessageDetails, AdvisorResult, TurnEventLike } from "./types.ts";

export interface AutoContextLike {
	hasUI?: boolean;
	ui?: {
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
	signal?: AbortSignal;
	sessionManager: { getBranch(): any[] };
}

export interface AutoAdvisorDeps {
	callAdvisor: (
		ctx: any,
		cfg: AdvisorConfig,
		opts: { question: string; transcript: string; extraContext?: string; kind: AdvisorKind; signal?: AbortSignal; suppressOk?: boolean },
	) => Promise<AdvisorCallAttempt>;
}

export function makeAdvisorMessage(
	kind: AdvisorKind,
	label: string,
	advice: string,
	opts: { modelLabel: string; question?: string; instruction: string; record?: AdvisorCallRecord },
): any {
	const record = opts.record;
	return {
		type: "custom_message",
		customType: "advisor",
		content: `[Advisor — ${label}]\n${advice}\n\n${opts.instruction}`,
		display: true,
		details: {
			kind,
			label,
			question: opts.question,
			answer: advice,
			model: opts.modelLabel,
			...(record
				? {
					callId: record.id,
					outcome: record.outcome,
					durationMs: record.durationMs,
					answerChars: record.answerChars,
					...(record.usage ? { usage: record.usage } : {}),
				}
				: {}),
		} satisfies AdvisorMessageDetails,
	};
}

/** Per-run automatic trigger state machine. */
export class AutoAdvisor {
	private autoCallsThisRun = 0;
	private turnsInRun = 0;
	private finalReviewedThisRun = false;
	private consecutiveToolErrors = 0;
	private errorAdviceGiven = false;
	private autoErrorNotified = false;

	private readonly deps: AutoAdvisorDeps;

	constructor(deps: AutoAdvisorDeps) {
		this.deps = deps;
	}

	resetRun(): void {
		this.autoCallsThisRun = 0;
		this.turnsInRun = 0;
		this.finalReviewedThisRun = false;
		this.consecutiveToolErrors = 0;
		this.errorAdviceGiven = false;
		this.autoErrorNotified = false;
	}

	private notifyAutoError(ctx: AutoContextLike, error: unknown): void {
		if (this.autoErrorNotified) return;
		this.autoErrorNotified = true;
		const message = error instanceof Error ? error.message : String(error);
		if (ctx.hasUI) ctx.ui?.notify(`Auto advisor skipped: ${message}`, "warning");
	}

	async onTurnEnd(event: TurnEventLike, ctx: AutoContextLike, cfg: AdvisorConfig): Promise<any> {
		const failedResults = event.toolResults.filter((result) => result.isError === true);
		if (event.toolResults.length > 0) {
			if (failedResults.length > 0) {
				this.consecutiveToolErrors += failedResults.length;
			} else {
				this.consecutiveToolErrors = 0;
				this.errorAdviceGiven = false;
			}
		}
		const auto = cfg.auto;
		if (!auto.enabled) return undefined;
		this.turnsInRun++;

		const message = event.message;
		const isFinalAnswer =
			event.outcome === "completed" &&
			message?.role === "assistant" &&
			event.toolResults.length === 0 &&
			!messageHasToolCalls(message) &&
			message.stopReason === "stop";
		const newEntries: any[] = [];
		let wantContinue = false;
		const canCall = () => this.autoCallsThisRun < auto.maxCallsPerRun;
		const transcript = () => buildTranscript(ctx.sessionManager.getBranch(), cfg.maxTranscriptChars);

		const runAuto = async (question: string, kind: AdvisorKind, extraContext?: string): Promise<{ record: AdvisorCallRecord; result: AdvisorResult } | undefined> => {
			this.autoCallsThisRun++;
			try {
				const attempt = await this.deps.callAdvisor(ctx, cfg, {
					question,
					transcript: transcript(),
					extraContext,
					kind,
					signal: ctx.signal,
					suppressOk: true,
				});
				if (attempt.error !== undefined) {
					this.notifyAutoError(ctx, attempt.error);
					return undefined;
				}
				if (attempt.result === undefined) return undefined;
				return { record: attempt.record, result: attempt.result };
			} catch (error) {
				this.notifyAutoError(ctx, error);
				return undefined;
			}
		};

		if (auto.toolErrorThreshold > 0 && !this.errorAdviceGiven && this.consecutiveToolErrors >= auto.toolErrorThreshold && canCall()) {
			this.errorAdviceGiven = true;
			const attempt = await runAuto(buildErrorQuestion(failedResults), "auto-error");
			if (attempt && attempt.record.outcome !== "ok-suppressed") {
				newEntries.push(makeAdvisorMessage("auto-error", kindLabel("auto-error"), attempt.result.text, {
					modelLabel: attempt.result.modelLabel,
					question: attempt.record.question,
					instruction: "Apply this guidance to fix the failing tool calls and continue the task. Do not repeat the same failing approach.",
					record: attempt.record,
				}));
				if (event.toolResults.length === 0) wantContinue = true;
			}
		}

		if (auto.reviewFinalAnswer && isFinalAnswer && !this.finalReviewedThisRun && canCall()) {
			this.finalReviewedThisRun = true;
			const branch = ctx.sessionManager.getBranch();
			const lastUserRequest = getLastUserRequest(branch);
			const assistantAnswer = contentText(message.content);
			const attempt = await runAuto(buildFinalReviewQuestion(lastUserRequest, assistantAnswer), "auto-final");
			if (attempt && attempt.record.outcome !== "ok-suppressed") {
				newEntries.push(makeAdvisorMessage("auto-final", kindLabel("auto-final"), attempt.result.text, {
					modelLabel: attempt.result.modelLabel,
					question: attempt.record.question,
					instruction: "Revise your answer (or continue working if the advisor says work is missing) to address these points, then respond again.",
					record: attempt.record,
				}));
				wantContinue = true;
			}
		}

		if (
			!isFinalAnswer &&
			auto.everyNTurns > 0 &&
			this.turnsInRun % auto.everyNTurns === 0 &&
			newEntries.length === 0 &&
			canCall()
		) {
			const attempt = await runAuto(buildProgressQuestion(), "auto-progress");
			if (attempt && attempt.record.outcome !== "ok-suppressed") {
				newEntries.push(makeAdvisorMessage("auto-progress", kindLabel("auto-progress"), attempt.result.text, {
					modelLabel: attempt.result.modelLabel,
					question: attempt.record.question,
					instruction: "Take this advice into account and continue the task.",
					record: attempt.record,
				}));
				if (event.toolResults.length === 0) wantContinue = true;
			}
		}

		if (newEntries.length === 0) return undefined;
		return {
			entries: [...event.entries, ...newEntries],
			...(wantContinue ? { continue: true } : {}),
		};
	}
}
