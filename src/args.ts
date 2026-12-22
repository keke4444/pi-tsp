/** Parsing the `pi` command line for the TSP frontend: what the RPC child takes and what starts a prompt. */

export interface ParsedArgs {
	/** Run the real Pi CLI directly instead of the TSP frontend. */
	passthrough: boolean;
	/** Arguments handed to `pi --mode rpc` (without `--mode rpc` itself). */
	childArgs: string[];
	/** First prompt typed on the command line, sent once the session is ready. */
	prompt?: string;
}

const VALUE_FLAGS = new Set([
	"--provider",
	"--model",
	"--api-key",
	"--system-prompt",
	"--append-system-prompt",
	"--session",
	"--session-id",
	"--fork",
	"--session-dir",
	"--agent-dir",
	"--name",
	"-n",
	"--models",
	"--tools",
	"-t",
	"--exclude-tools",
	"-xt",
	"--thinking",
	"--extension",
	"-e",
	"--skill",
	"--prompt-template",
	"--theme",
	"--use-theme",
	"--mode",
	"--tui-mode",
	"--export",
	"--list-models",
]);

const BOOL_FLAGS = new Set([
	"--continue",
	"-c",
	"--resume",
	"-r",
	"--no-session",
	"--no-tools",
	"-nt",
	"--no-builtin-tools",
	"-nbt",
	"--no-extensions",
	"-ne",
	"--no-mcp",
	"--no-skills",
	"-ns",
	"--no-prompt-templates",
	"-np",
	"--no-themes",
	"--no-context-files",
	"-nc",
	"--verbose",
	"--approve",
	"-a",
	"--no-approve",
	"-na",
	"--offline",
]);

const PASSTHROUGH_FLAGS = new Set(["-p", "--print", "--help", "-h", "--version", "-v"]);
const SUBCOMMANDS = new Set(["install", "remove", "uninstall", "update", "list", "config", "auth", "mcp"]);

export function parseArgs(argv: readonly string[]): ParsedArgs {
	const childArgs: string[] = [];
	const promptParts: string[] = [];
	let afterDash = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (afterDash) {
			promptParts.push(arg);
			continue;
		}
		if (arg === "--") {
			afterDash = true;
			continue;
		}
		if (arg.startsWith("@")) return { passthrough: true, childArgs: [] };
		if (arg.startsWith("-")) {
			const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
			if (PASSTHROUGH_FLAGS.has(name) || name === "--mode" || name === "--tui-mode" || name === "--export" || name === "--list-models") {
				return { passthrough: true, childArgs: [] };
			}
			if (VALUE_FLAGS.has(name)) {
				if (arg.includes("=")) {
					childArgs.push(arg);
				} else {
					const value = argv[i + 1];
					if (value === undefined) return { passthrough: true, childArgs: [] };
					childArgs.push(arg, value);
					i++;
				}
				continue;
			}
			if (BOOL_FLAGS.has(name)) {
				childArgs.push(arg);
				continue;
			}
			// An unknown flag may belong to an extension or a newer CLI: let Pi itself read it.
			return { passthrough: true, childArgs: [] };
		}
		if (promptParts.length === 0 && SUBCOMMANDS.has(arg)) return { passthrough: true, childArgs: [] };
		promptParts.push(arg);
	}
	const prompt = promptParts.length > 0 ? promptParts.join(" ") : undefined;
	return { passthrough: false, childArgs, prompt };
}
