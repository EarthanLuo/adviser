export function isChildProcess(env: Record<string, string | undefined> = process.env): boolean {
	return env.PI_SUBAGENT_CHILD === "1";
}
