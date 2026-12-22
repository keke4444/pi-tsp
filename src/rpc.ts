/**
 * Minimal JSONL client for `pi --mode rpc`, plus resolution of the real `pi`
 * behind any `pi` shim we install.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export interface PiCommand {
	command: string;
	args: string[];
}

const PI_PACKAGE_CLI = join("node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function pathDirs(): string[] {
	const pathEnv = process.env.PATH ?? process.env.Path ?? "";
	return pathEnv.split(process.platform === "win32" ? ";" : ":").filter(Boolean);
}

/** The installed npm package (`node_modules/@earendil-works/pi-coding-agent`) found on PATH. */
function findPiPackage(): { dir: string; cli: string } | undefined {
	for (const dir of pathDirs()) {
		const cli = join(dir, PI_PACKAGE_CLI);
		if (isFile(cli)) return { dir, cli };
	}
	return undefined;
}

/** A `pi` launcher found on PATH that is not our own shim. */
function findRealPi(): { launcher: string; dir: string } | undefined {
	const exts = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
	for (const dir of pathDirs()) {
		for (const ext of exts) {
			const candidate = join(dir, `pi${ext}`);
			if (!isFile(candidate)) continue;
			if (ext === ".cmd" || ext === ".bat") {
				let text = "";
				try {
					text = readFileSync(candidate, "utf8").slice(0, 2048);
				} catch {
					continue;
				}
				// Our dispatcher names pi-tsp; skip it only when the real package is not beside it.
				if (text.includes("pi-tsp") && !isFile(join(dir, PI_PACKAGE_CLI))) continue;
			}
			return { launcher: candidate, dir };
		}
	}
	return undefined;
}

/** How to start the real Pi CLI: `node <cli.js>` when it is the npm package, else the launcher itself. */
export function resolvePi(): PiCommand {
	const override = process.env.PI_TSP_PI;
	if (override) {
		if (override.endsWith(".js")) {
			const node = Bun.which("node") ?? Bun.which("bun") ?? "node";
			return { command: node, args: [override] };
		}
		return { command: override, args: [] };
	}
	const node = Bun.which("node");
	const bun = Bun.which("bun");
	const pkg = findPiPackage();
	if (pkg) {
		if (node) return { command: node, args: [pkg.cli] };
		if (bun) return { command: bun, args: [pkg.cli] };
	}
	const found = findRealPi();
	if (found) {
		const cli = join(found.dir, PI_PACKAGE_CLI);
		if (isFile(cli)) {
			if (node) return { command: node, args: [cli] };
			if (bun) return { command: bun, args: [cli] };
		}
		return { command: found.launcher, args: [], ...(process.platform === "win32" ? { shell: true } : {}) } as PiCommand;
	}
	return { command: "pi", args: [], ...(process.platform === "win32" ? { shell: true } : {}) } as PiCommand;
}

let cachedVersion: string | undefined | null = null;

/** The installed Pi version (from its package.json), when one can be read. */
export function piVersion(): string | undefined {
	if (cachedVersion !== null) return cachedVersion ?? undefined;
	cachedVersion = undefined;
	try {
		if (process.env.PI_TSP_VERSION) {
			cachedVersion = process.env.PI_TSP_VERSION;
			return cachedVersion;
		}
		const found = findPiPackage() ?? findRealPi();
		if (found) {
			const pkg = join(found.dir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
			if (isFile(pkg)) {
				const json = JSON.parse(readFileSync(pkg, "utf8"));
				if (typeof json.version === "string") cachedVersion = json.version;
			}
		}
	} catch {
		// version is decorative
	}
	return cachedVersion ?? undefined;
}

export interface RpcRecord {
	type?: string;
	id?: string;
	command?: string;
	success?: boolean;
	error?: string;
	data?: any;
	[key: string]: any;
}

export class PiRpc {
	readonly child: ChildProcess;
	#buffer = "";
	#nextId = 1;
	#pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }>();
	#listeners = new Set<(record: RpcRecord) => void>();
	#stderr = "";
	#closed = false;
	#exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
	onStderr?: (chunk: string) => void;

	constructor(command: PiCommand, args: string[], cwd: string) {
		this.child = spawn(command.command, [...command.args, ...args], {
			cwd,
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, PI_TSP_CLIENT: "1" },
			windowsHide: true,
			shell: (command as PiCommand & { shell?: boolean }).shell === true,
		});
		this.child.stdout?.setEncoding("utf8");
		this.child.stdout?.on("data", (chunk: string) => this.#onData(chunk));
		this.child.stderr?.setEncoding("utf8");
		this.child.stderr?.on("data", (chunk: string) => {
			this.#stderr = (this.#stderr + chunk).slice(-16000);
			this.onStderr?.(chunk);
		});
		this.child.on("error", error => {
			this.#rejectAll(error instanceof Error ? error : new Error(String(error)));
			this.#emitExit(null, null);
		});
		this.child.on("exit", (code, signal) => {
			this.#closed = true;
			this.#rejectAll(new Error(`pi exited (code ${code ?? "?"})${this.#stderr.trim() ? `: ${this.#stderr.trim().split("\n").slice(-3).join(" | ")}` : ""}`));
			this.#emitExit(code, signal);
		});
	}

	#exited = false;
	#emitExit(code: number | null, signal: NodeJS.Signals | null): void {
		if (this.#exited) return;
		this.#exited = true;
		for (const listener of [...this.#exitListeners]) listener(code, signal);
	}

	/** Run `listener` when the Pi child exits (or fails to start). Returns the removal. */
	onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void {
		this.#exitListeners.add(listener);
		return () => this.#exitListeners.delete(listener);
	}

	get stderr(): string {
		return this.#stderr;
	}

	/** Read records as LF-delimited JSON without treating Unicode line separators as boundaries. */
	#onData(chunk: string): void {
		this.#buffer += chunk;
		let index: number;
		while ((index = this.#buffer.indexOf("\n")) >= 0) {
			let line = this.#buffer.slice(0, index);
			this.#buffer = this.#buffer.slice(index + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (!line.trim()) continue;
			let record: RpcRecord;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			this.#dispatch(record);
		}
	}

	#dispatch(record: RpcRecord): void {
		if (record.type === "response" && typeof record.id === "string") {
			const entry = this.#pending.get(record.id);
			if (entry) {
				this.#pending.delete(record.id);
				entry.resolve(record);
			}
		}
		for (const listener of [...this.#listeners]) listener(record);
	}

	#rejectAll(error: Error): void {
		for (const entry of this.#pending.values()) entry.reject(error);
		this.#pending.clear();
	}

	onEvent(listener: (record: RpcRecord) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Send a command and await its correlated `response`. */
	command(payload: Record<string, unknown>, timeoutMs = 60_000): Promise<RpcRecord> {
		const id = typeof payload.id === "string" ? payload.id : `c${this.#nextId++}`;
		return new Promise((resolve, reject) => {
			if (this.#closed || !this.child.stdin) {
				reject(new Error("pi process is not running"));
				return;
			}
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error(`pi command timed out: ${String(payload.type)}`));
			}, timeoutMs);
			this.#pending.set(id, {
				resolve: value => {
					clearTimeout(timer);
					resolve(value);
				},
				reject: error => {
					clearTimeout(timer);
					reject(error);
				},
			});
			try {
				this.child.stdin!.write(`${JSON.stringify({ ...payload, id })}\n`);
			} catch (error) {
				this.#pending.delete(id);
				clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	/** Send a fire-and-forget record. */
	send(payload: Record<string, unknown>): void {
		if (this.#closed || !this.child.stdin) return;
		try {
			this.child.stdin.write(`${JSON.stringify(payload)}\n`);
		} catch {
			// The exit handler reports a dead child.
		}
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		try {
			this.child.stdin?.end();
		} catch {
			// ignore
		}
		const exited = new Promise<void>(resolve => this.child.once("exit", () => resolve()));
		await Promise.race([exited, new Promise<void>(resolve => setTimeout(resolve, 1200))]);
		if (!this.#closed) {
			try {
				this.child.kill();
			} catch {
				// ignore
			}
		}
	}
}

/** Whether a path exists (used by tests). */
export function pathExists(path: string): boolean {
	return existsSync(path);
}
