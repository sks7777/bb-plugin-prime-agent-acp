// bb-attach — attach the current prime-agent session to a bb thread (PRIME-25).
//
// Wraps `bb prime-agent attach` (from the bb-plugin-prime-agent-acp plugin).
// The command registers the session in the ACP session registry and writes a
// pending-attach record that the plugin bridge consumes on the target
// thread's next turn, replaying the session history into the bb timeline.
//
// Usage:
//   /bb-attach                          attach to a new bb thread (fork copy)
//   /bb-attach --thread thr_xxx         attach to an existing bb thread
//   /bb-attach --mode load [--thread …] bind the same session id (hand-off)
//   /bb-attach <free text>              first prompt for a new thread
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

interface BbAttachResult {
	ok?: boolean;
	threadId?: string;
	acpSessionId?: string;
	sessionFile?: string;
	mode?: string;
	hint?: string;
	error?: string;
}

function parseArgs(rawArgs: string): string[] {
	// Split on whitespace, keeping quoted segments together.
	const matches = rawArgs.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
	return matches.map((part) => part.replace(/^"|"$/g, ""));
}

function readFlag(argv: string[], flag: string): string | undefined {
	const index = argv.indexOf(flag);
	return index >= 0 ? argv[index + 1] : undefined;
}

export default function (pi: any) {
	pi.registerCommand("bb-attach", {
		description: "Attach this prime-agent session to a bb thread (PRIME-25)",
		handler: async (args: string, ctx: any) => {
			const sessionFile = ctx.sessionManager?.getSessionFile?.();
			if (sessionFile === undefined || sessionFile === null || sessionFile === "") {
				ctx.ui.notify("bb-attach: the current session has not been persisted yet; send a message first.", "error");
				return;
			}
			const argv = parseArgs(args.trim());
			const bb = process.env["BB_CLI"]?.trim() ?? "bb";
			const cliArgs = [ "prime-agent", "attach", "--session", sessionFile ];
			const threadId = readFlag(argv, "--thread");
			if (threadId !== undefined) cliArgs.push("--thread", threadId);
			const mode = readFlag(argv, "--mode");
			if (mode !== undefined) cliArgs.push("--mode", mode);
			const title = readFlag(argv, "--title");
			if (title !== undefined) cliArgs.push("--title", title);
			const project = readFlag(argv, "--project");
			if (project !== undefined) cliArgs.push("--project", project);
			const promptParts = argv.filter((part, index) => {
				const flagNames = [ "--thread", "--mode", "--title", "--project" ];
				const flagIndex = flagNames.indexOf(part);
				if (flagIndex >= 0) return false;
				const previous = argv[index - 1];
				return previous === undefined || flagNames.includes(previous) === false;
			});
			if (promptParts.length > 0) cliArgs.push("--prompt", promptParts.join(" "));
			let stdout = "";
			try {
				const result = await execFileAsync(bb, cliArgs, { cwd: ctx.cwd, maxBuffer: 1024 * 1024 });
				stdout = result.stdout;
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`bb-attach failed: ${detail}`, "error");
				return;
			}
			let payload: BbAttachResult = {};
			try {
				const parsed = JSON.parse(stdout) as unknown;
				if (parsed !== null && typeof parsed === "object") payload = parsed as BbAttachResult;
			} catch {
				payload = {};
			}
			if (payload.ok !== true) {
				ctx.ui.notify(`bb-attach failed: ${payload.error ?? (stdout.trim() || "unknown error")}`, "error");
				return;
			}
			const target = payload.threadId !== undefined && payload.threadId !== "" ? `bb thread ${payload.threadId}` : "a new bb thread";
			if (threadId !== undefined) {
				ctx.ui.notify(`Attached to ${target} (${payload.mode ?? "fork"}). Send a message in bb to apply.`, "success");
			} else {
				ctx.ui.notify(`Attached to ${target} (${payload.mode ?? "fork"}). History is replaying in the thread.`, "success");
			}
			if (payload.hint !== undefined) {
				ctx.ui.notify(payload.hint, "info");
			}
		},
	});
}
