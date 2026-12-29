export function isChildProcess(env: Record<string, string | undefined> = process.env): boolean {
	return env.PI_SUBAGENT_CHILD === "1";
}

/** Advisor belongs to the visible main session only; child/headless sessions are rejected. */
export function isMainAgentContext(ctx: { mode?: string; hasUI?: boolean } | undefined): boolean {
	return !isChildProcess() && ctx?.hasUI === true && (ctx.mode === "tui" || ctx.mode === "rpc");
}
