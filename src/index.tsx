/**
 * pi-tsp entry: inside a Tern pane run Pi in the native TSP frontend; anywhere
 * else (or for Pi's own one-shot modes and subcommands) run the real Pi CLI.
 */
import { spawn } from "node:child_process";
import { parseArgs } from "./args";
import { resolvePi } from "./rpc";

function inTernPane(): boolean {
	if (process.env.TERM_PROGRAM?.toLowerCase() !== "tern") return false;
	if (process.env.TERN_TSP === "0") return false;
	if (process.env.TMUX || process.env.STY || process.env.ZELLIJ) return false;
	return Boolean(process.stdout.isTTY);
}

async function runPiDirect(argv: readonly string[]): Promise<never> {
	const pi = resolvePi();
	const child = spawn(pi.command, [...pi.args, ...argv], {
		stdio: "inherit",
		env: process.env,
		shell: (pi as { shell?: boolean }).shell === true,
	});
	const forward = (signal: NodeJS.Signals): void => {
		try {
			child.kill(signal);
		} catch {
			// already gone
		}
	};
	process.on("SIGINT", forward);
	process.on("SIGTERM", forward);
	child.on("exit", (code, signal) => {
		process.exit(code ?? (signal ? 1 : 0));
	});
	child.on("error", error => {
		console.error(`pi-tsp: cannot run pi: ${error.message}`);
		process.exit(1);
	});
	return new Promise<never>(() => {});
}

const argv = process.argv.slice(2);
const parsed = parseArgs(argv);
if (parsed.passthrough || !inTernPane()) {
	await runPiDirect(argv);
} else {
	const { startApp } = await import("./app");
	await startApp(parsed);
}
