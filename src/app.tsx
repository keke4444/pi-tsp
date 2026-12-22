/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * pi-tsp: Pi's coding agent in a Tern-native surface.
 *
 * Drives `pi --mode rpc` over JSONL and draws the session with the Tern
 * Surface Protocol (`@oh-my-pi/pi-tui`): welcome card, streaming transcript,
 * tool cards, composer, model/thinking/context bar and extension dialogs.
 */
import { appendFileSync } from "node:fs";
import type {
	TspCardStatus,
	TspPickerAction,
	TspPickerColumn,
	TspPickerItem,
	TspPickerLevel,
	TspPickerScope,
	TspText,
	TspTone,
} from "@oh-my-pi/pi-wire";
import {
	computed,
	createRoot,
	createSurface,
	effect,
	For,
	type JSXNode,
	type KeyEvent,
	type Signal,
	signal,
	startHost,
	type UiNode,
} from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { ParsedArgs } from "./args";
import { PiRpc, piVersion, resolvePi, type RpcRecord } from "./rpc";

// ─── Types ──────────────────────────────────────────────────────────────────

interface ModelInfo {
	id: string;
	name?: string;
	provider: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	[key: string]: unknown;
}

interface SessionStats {
	sessionFile?: string;
	sessionId?: string;
	userMessages?: number;
	assistantMessages?: number;
	toolCalls?: number;
	tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
	cost?: number;
	contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}

interface UserEntry {
	kind: "user";
	id: string;
	text: string;
	images: number;
}

interface AssistantEntry {
	kind: "assistant";
	id: string;
	thinking: Signal<string>;
	text: Signal<string>;
	streaming: Signal<boolean>;
	error: Signal<string | undefined>;
	stopReason: Signal<string | undefined>;
	thoughtCollapsed: Signal<boolean>;
	/**
	 * Let Tern's work fold take this thinking as a step (`omp.thinking`), for turns
	 * that call tools; a thought-only answer shows it as its own collapsible section.
	 */
	workThought: Signal<boolean>;
}

interface ToolEntry {
	kind: "tool";
	id: string;
	callId: string;
	name: string;
	title: string;
	target: Signal<string>;
	targetKind: "command" | "path" | "pattern" | "query" | "text";
	status: Signal<TspCardStatus>;
	output: Signal<string>;
	exit: Signal<number | null | undefined>;
	duration: Signal<number | undefined>;
	collapsed: Signal<boolean>;
	args: unknown;
}

interface NoticeEntry {
	kind: "notice";
	id: string;
	text: Signal<string>;
	tone: Signal<TspTone | undefined>;
}

type Entry = UserEntry | AssistantEntry | ToolEntry | NoticeEntry;

interface PickerItem {
	id: string;
	label: string;
	detail?: string;
	current?: boolean;
}

interface PickerOpts {
	noun?: string;
	selected?: string | null;
	searchable?: boolean;
	current?: string[];
	message?: string;
	placeholder?: string;
}

// ─── Signals ────────────────────────────────────────────────────────────────

const entries = signal<Entry[]>([]);
const running = signal(false);
const workingText = signal<string | null>(null);
const stateModel = signal<ModelInfo | null>(null);
const thinkingLevel = signal("off");
const thinkingLevels = signal<string[]>([]);
const models = signal<ModelInfo[]>([]);
const recentModels = signal<string[]>([]);
const stats = signal<SessionStats | null>(null);
const sessionName = signal<string | undefined>(undefined);
const queueState = signal<{ steering: string[]; followUp: string[] }>({ steering: [], followUp: [] });
const extStatus = signal<Record<string, string>>({});
const extWidgets = signal<Record<string, string[]>>({});
const dialog = signal<DialogState | null>(null);
const toast = signal<{ text: string; sub?: string } | null>(null);
const draft = signal("");
const cursor = signal(0);
const cwd = process.cwd();

function dbg(message: string): void {
	const file = process.env.PI_TSP_LOG;
	if (!file) return;
	try {
		appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
	} catch {
		// debug logging never breaks the app
	}
}

const SHUTDOWN = { value: false };
let rpc!: PiRpc;
let host: Awaited<ReturnType<typeof startHost>> | undefined;
let surface!: ReturnType<typeof createSurface>;
let editorNode: UiNode | null = null;
let dialogPickNode: UiNode | null = null;
let dialogFieldNode: UiNode | null = null;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

let seq = 0;
function nextId(prefix: string): string {
	return `${prefix}-${++seq}`;
}

// ─── Entry helpers ──────────────────────────────────────────────────────────

function addEntry(entry: Entry): void {
	entries.set([...entries(), entry]);
}

function addUser(text: string, images = 0): UserEntry {
	const entry: UserEntry = { kind: "user", id: nextId("u"), text, images };
	addEntry(entry);
	return entry;
}

function addAssistant(
	init: {
		thinking?: string;
		text?: string;
		streaming?: boolean;
		error?: string;
		stopReason?: string;
		workThought?: boolean;
	} = {},
): AssistantEntry {
	const entry: AssistantEntry = {
		kind: "assistant",
		id: nextId("a"),
		thinking: signal(init.thinking ?? ""),
		text: signal(init.text ?? ""),
		streaming: signal(init.streaming === true),
		error: signal(init.error),
		stopReason: signal(init.stopReason),
		thoughtCollapsed: signal(true),
		workThought: signal(init.workThought === true),
	};
	addEntry(entry);
	return entry;
}

function addNotice(text: string, tone?: TspTone): NoticeEntry {
	const entry: NoticeEntry = { kind: "notice", id: nextId("n"), text: signal(text), tone: signal(tone) };
	addEntry(entry);
	return entry;
}

function makeTool(callId: string, name: string, args: unknown, status: TspCardStatus): ToolEntry {
	const info = describeTool(name, args);
	return {
		kind: "tool",
		id: nextId("t"),
		callId,
		name,
		title: info.title,
		target: signal(info.target),
		targetKind: info.targetKind,
		status: signal(status),
		output: signal(""),
		exit: signal(undefined),
		duration: signal(undefined),
		collapsed: signal(false),
		args,
	};
}

function compactArgs(args: unknown): string {
	if (args === null || args === undefined) return "";
	if (typeof args === "string") return args;
	if (typeof args !== "object") return String(args);
	const obj = args as Record<string, unknown>;
	const keys = Object.keys(obj);
	if (keys.length === 0) return "";
	return keys.map(key => `${key}=${typeof obj[key] === "string" ? obj[key] : JSON.stringify(obj[key])}`).join(" ");
}

function describeTool(name: string, args: unknown): { title: string; target: string; targetKind: ToolEntry["targetKind"] } {
	const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
	const str = (value: unknown): string => (typeof value === "string" ? value : value === undefined || value === null ? "" : String(value));
	switch (name) {
		case "bash":
			return { title: "Bash", target: str(a.command), targetKind: "command" };
		case "read":
			return { title: "Read", target: str(a.path ?? a.file_path), targetKind: "path" };
		case "write":
			return { title: "Write", target: str(a.path ?? a.file_path), targetKind: "path" };
		case "edit":
			return { title: "Edit", target: str(a.path ?? a.file_path), targetKind: "path" };
		case "grep":
			return { title: "Grep", target: str(a.pattern), targetKind: "pattern" };
		case "find":
			return { title: "Find", target: str(a.pattern ?? a.glob ?? a.path), targetKind: "pattern" };
		case "ls":
			return { title: "List", target: str(a.path), targetKind: "path" };
		default:
			return {
				title: name.replace(/^mcp__/, "").replace(/^./, ch => ch.toUpperCase()),
				target: compactArgs(args),
				targetKind: "text",
			};
	}
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string") out += b.text;
		else if (b.type === "image") out += "[image]";
	}
	return out;
}

function contentImages(content: unknown): number {
	if (!Array.isArray(content)) return 0;
	let count = 0;
	for (const block of content) {
		if (block && typeof block === "object" && (block as Record<string, unknown>).type === "image") count++;
	}
	return count;
}

function splitAssistantContent(content: unknown): { text: string; thinking: string; toolCalls: Record<string, unknown>[] } {
	let text = "";
	let thinking = "";
	const toolCalls: Record<string, unknown>[] = [];
	if (typeof content === "string") return { text: content, thinking, toolCalls };
	if (Array.isArray(content)) {
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const b = block as Record<string, unknown>;
			if (b.type === "text" && typeof b.text === "string") text += b.text;
			else if (b.type === "thinking" && typeof b.thinking === "string") thinking += b.thinking;
			else if (b.type === "toolCall") toolCalls.push(b);
		}
	}
	return { text, thinking, toolCalls };
}

function resultText(result: unknown): string {
	if (!result) return "";
	if (typeof result === "string") return result;
	if (typeof result !== "object") return String(result);
	const obj = result as Record<string, unknown>;
	if (Array.isArray(obj.content)) return contentText(obj.content);
	if (typeof obj.content === "string") return obj.content;
	if (typeof obj.output === "string") return obj.output;
	try {
		return JSON.stringify(result, null, 2);
	} catch {
		return "";
	}
}

function resultExit(result: unknown): number | undefined {
	if (!result || typeof result !== "object") return undefined;
	const details = (result as Record<string, unknown>).details;
	if (details && typeof details === "object") {
		const code = (details as Record<string, unknown>).exitCode;
		if (typeof code === "number") return code;
	}
	const code = (result as Record<string, unknown>).exitCode;
	return typeof code === "number" ? code : undefined;
}

// ─── Tool map & live assistant state ────────────────────────────────────────

const toolByCallId = new Map<string, ToolEntry>();
let liveAssistant: AssistantEntry | null = null;
let liveTurnHasTools = false;
let liveBlocks = new Map<number, { type: "text" | "thinking"; text: string }>();

function recombineLive(): void {
	if (!liveAssistant) return;
	const indices = [...liveBlocks.keys()].sort((a, b) => a - b);
	let text = "";
	let thinking = "";
	for (const index of indices) {
		const block = liveBlocks.get(index)!;
		if (block.type === "text") text += block.text;
		else thinking += block.text;
	}
	liveAssistant.text.set(text);
	liveAssistant.thinking.set(thinking);
}

function historyEntries(messages: unknown[]): Entry[] {
	const out: Entry[] = [];
	const byCall = new Map<string, ToolEntry>();
	let turnHasTools = false;
	for (const raw of messages) {
		if (!raw || typeof raw !== "object") continue;
		const msg = raw as Record<string, any>;
		const role = msg.role;
		if (role === "user") {
			turnHasTools = false;
			out.push({ kind: "user", id: nextId("u"), text: contentText(msg.content), images: contentImages(msg.content) });
		} else if (role === "assistant") {
			const parsed = splitAssistantContent(msg.content);
			const error = msg.stopReason === "error" && typeof msg.errorMessage === "string" ? msg.errorMessage : undefined;
			const workThought = turnHasTools || parsed.toolCalls.length > 0;
			if (parsed.toolCalls.length > 0) turnHasTools = true;
			out.push({
				kind: "assistant",
				id: nextId("a"),
				thinking: signal(parsed.thinking),
				text: signal(parsed.text),
				streaming: signal(false),
				error: signal(error),
				stopReason: signal(typeof msg.stopReason === "string" ? msg.stopReason : undefined),
				thoughtCollapsed: signal(true),
				workThought: signal(workThought),
			});
			for (const call of parsed.toolCalls) {
				const callId = String(call.id ?? nextId("call"));
				const name = String(call.name ?? "tool");
				const tool = makeTool(callId, name, call.arguments, "pending");
				byCall.set(callId, tool);
				out.push(tool);
			}
		} else if (role === "toolResult") {
			const callId = String(msg.toolCallId ?? "");
			const tool = byCall.get(callId);
			if (tool) {
				tool.output.set(contentText(msg.content) || resultText(msg));
				tool.status.set(msg.isError ? "error" : "done");
				const exit = resultExit(msg);
				if (exit !== undefined) tool.exit.set(exit);
			}
		} else if (role === "bashExecution") {
			const tool = makeTool(nextId("bash"), "bash", { command: msg.command ?? "" }, msg.exitCode === 0 || msg.exitCode == null ? "done" : "error");
			tool.output.set(typeof msg.output === "string" ? msg.output : "");
			if (typeof msg.exitCode === "number") tool.exit.set(msg.exitCode);
			out.push(tool);
		} else if (role === "compactionSummary") {
			out.push({
				kind: "notice",
				id: nextId("n"),
				text: signal(`Context compacted${typeof msg.tokensBefore === "number" ? ` (${formatTokens(msg.tokensBefore)} tokens before)` : ""}`),
				tone: signal("muted" as TspTone | undefined),
			});
		} else if (role === "branchSummary") {
			out.push({ kind: "notice", id: nextId("n"), text: signal("Switched branch"), tone: signal("muted") });
		} else if (role === "custom" && msg.display !== false) {
			const text = contentText(msg.content);
			if (text) out.push({ kind: "notice", id: nextId("n"), text: signal(text), tone: signal(undefined) });
		}
	}
	for (const tool of byCall.values()) {
		if (tool.status() === "pending") tool.status.set(tool.output() ? "done" : "cancelled");
	}
	return out;
}

// ─── RPC actions ────────────────────────────────────────────────────────────

function formatTokens(value: number): string {
	if (!Number.isFinite(value)) return "";
	if (value >= 1_000_000) return `${Math.round((value / 1_000_000) * 10) / 10}M`;
	if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
	return String(value);
}

function showToast(text: string, sub?: string): void {
	toast.set({ text, sub });
	if (toastTimer) clearTimeout(toastTimer);
	toastTimer = setTimeout(() => toast.set(null), 3500);
}

async function safeCommand(payload: Record<string, unknown>, timeoutMs?: number): Promise<RpcRecord | undefined> {
	try {
		return await rpc.command(payload, timeoutMs);
	} catch (error) {
		addNotice(error instanceof Error ? error.message : String(error), "error");
		return undefined;
	}
}

async function refreshState(): Promise<void> {
	const res = await safeCommand({ type: "get_state" });
	if (!res?.success || !res.data) return;
	stateModel.set(res.data.model ?? null);
	if (typeof res.data.thinkingLevel === "string") thinkingLevel.set(res.data.thinkingLevel);
	sessionName.set(typeof res.data.sessionName === "string" ? res.data.sessionName : undefined);
	if (res.data.isStreaming === true) running.set(true);
}

async function refreshStats(): Promise<void> {
	const res = await safeCommand({ type: "get_session_stats" });
	if (res?.success && res.data) stats.set(res.data as SessionStats);
}

async function refreshModels(): Promise<void> {
	const res = await safeCommand({ type: "get_available_models" });
	if (res?.success && Array.isArray(res.data?.models)) models.set(res.data.models as ModelInfo[]);
}

async function refreshThinkingLevels(): Promise<void> {
	const res = await safeCommand({ type: "get_available_thinking_levels" });
	if (res?.success && Array.isArray(res.data?.levels)) thinkingLevels.set(res.data.levels as string[]);
}

async function sendPrompt(message: string): Promise<void> {
	const payload = running() ? { type: "steer", message } : { type: "prompt", message };
	const res = await safeCommand(payload);
	if (!res) return;
	if (!res.success) {
		addNotice(`Pi: ${res.error ?? "prompt failed"}`, "error");
		return;
	}
	if (!running()) {
		running.set(true);
		workingText.set("Thinking…");
	}
}

async function setModelById(key: string, thinking?: string): Promise<void> {
	const found = models().find(m => `${m.provider}/${m.id}` === key || m.id === key || m.name === key);
	if (!found) {
		addNotice(`Unknown model: ${key}`, "error");
		return;
	}
	const res = await safeCommand({ type: "set_model", provider: found.provider, modelId: found.id });
	if (!res) return;
	if (!res.success) {
		addNotice(`Pi: ${res.error ?? "cannot switch model"}`, "error");
		return;
	}
	stateModel.set((res.data as ModelInfo) ?? found);
	rememberModel(modelKey(found));
	if (thinking) {
		const supported = modelLevels((res.data as ModelInfo) ?? found);
		if (supported.includes(thinking)) {
			await safeCommand({ type: "set_thinking_level", level: thinking });
		}
	}
	await refreshThinkingLevels();
	await refreshState();
	addNotice(`Model: ${found.name ?? found.id} · ${found.provider}${thinking ? ` · thinking ${thinking}` : ""}`, "muted");
}

async function switchModelPattern(pattern: string): Promise<void> {
	if (models().length === 0) await refreshModels();
	const q = pattern.toLowerCase();
	const list = models();
	const key = (m: ModelInfo) => `${m.provider}/${m.id}`;
	let matches = list.filter(m => key(m).toLowerCase() === q || m.id.toLowerCase() === q || (m.name ?? "").toLowerCase() === q);
	if (matches.length === 0) matches = list.filter(m => `${key(m)} ${m.name ?? ""}`.toLowerCase().includes(q));
	if (matches.length === 1) {
		await setModelById(key(matches[0]!));
	} else if (matches.length === 0) {
		addNotice(`No model matches "${pattern}"`, "error");
	} else {
		addNotice(`"${pattern}" matches ${matches.length} models: ${matches.map(key).join(", ")}`, "warning");
	}
}

async function cycleThinking(): Promise<void> {
	const res = await safeCommand({ type: "cycle_thinking_level" });
	if (!res?.success) return;
	const level = res.data?.level;
	if (typeof level === "string") {
		thinkingLevel.set(level);
		addNotice(`Thinking: ${level}`, "muted");
	} else {
		addNotice("This model has no thinking levels", "muted");
	}
}

async function setThinkingLevel(level: string): Promise<void> {
	const levels = thinkingLevels();
	const match = levels.find(l => l.toLowerCase() === level.toLowerCase());
	if (!match) {
		addNotice(`Thinking levels: ${levels.join(", ") || "none"}`, "warning");
		return;
	}
	const res = await safeCommand({ type: "set_thinking_level", level: match });
	if (res?.success) {
		thinkingLevel.set(match);
		addNotice(`Thinking: ${match}`, "muted");
	} else if (res) {
		addNotice(`Pi: ${res.error ?? "cannot set thinking level"}`, "error");
	}
}

async function abortRun(): Promise<void> {
	if (!running()) return;
	workingText.set("Stopping…");
	await safeCommand({ type: "abort" }, 30_000);
}

async function newSession(): Promise<void> {
	const res = await safeCommand({ type: "new_session" });
	if (!res) return;
	if (res.data?.cancelled) {
		addNotice("New session cancelled", "warning");
		return;
	}
	entries.set([]);
	toolByCallId.clear();
	liveAssistant = null;
	liveBlocks.clear();
	queueState.set({ steering: [], followUp: [] });
	await refreshState();
	await refreshStats();
}

async function compactContext(instructions: string): Promise<void> {
	addNotice("Compacting context…", "muted");
	const payload: Record<string, unknown> = { type: "compact" };
	if (instructions) payload.customInstructions = instructions;
	const res = await safeCommand(payload, 300_000);
	if (!res) return;
	if (!res.success) {
		addNotice(`Pi: ${res.error ?? "compaction failed"}`, "error");
		return;
	}
	await refreshStats();
}

async function exportHtml(): Promise<void> {
	const res = await safeCommand({ type: "export_html" });
	if (res?.success && res.data?.path) addNotice(`Exported session to ${res.data.path}`, "success");
	else if (res) addNotice(`Pi: ${res.error ?? "export failed"}`, "error");
}

function sessionInfo(): string {
	const s = stats();
	const m = stateModel();
	const lines = [
		`Session: ${sessionName() ?? s?.sessionId ?? "?"}`,
		m ? `Model: ${m.name ?? m.id} (${m.provider}) · context ${formatTokens(m.contextWindow ?? 0)}` : "Model: none",
		`Context: ${contextPercentText()} used · ${s?.tokens ? `${formatTokens(s.tokens.total)} tokens` : "0 tokens"}`,
		`Messages: ${s?.totalMessages ?? 0} · tools: ${s?.toolCalls ?? 0}`,
		s?.sessionFile ? `File: ${s.sessionFile}` : "",
	]
		.filter(Boolean)
		.join("\n");
	return lines;
}

const HELP_TEXT = [
	"Commands:",
	"/model [pattern] — pick or switch model",
	"/thinking [level] — cycle or set thinking level",
	"/new — start a fresh session",
	"/compact [instructions] — compact context",
	"/abort — stop the current run (also Esc)",
	"/export — export session as HTML",
	"/session — show session, model and context facts",
	"/name <name> — rename the session",
	"/quit — leave Pi",
	"!command — run a shell command in the session",
	"Anything else is sent to Pi; /name commands registered by extensions run too.",
].join("\n");

// ─── Dialogs ────────────────────────────────────────────────────────────────

const PICKER_ACTIONS: readonly TspPickerAction[] = [
	{ id: "confirm", label: "Select", keys: ["enter"], primary: true },
	{ id: "cancel", label: "Cancel", keys: ["esc"], end: true },
];

class PickerDialog {
	readonly kind = "picker" as const;
	readonly id = nextId("dlg");
	readonly selected: Signal<string | null>;
	readonly query = signal("");
	readonly queryCursor = signal(0);
	#finished = false;

	constructor(
		readonly title: string,
		readonly items: readonly PickerItem[],
		readonly finish: (id: string | null) => void,
		readonly opts: PickerOpts = {},
	) {
		this.selected = signal(opts.selected ?? items[0]?.id ?? null);
	}

	get searchable(): boolean {
		return this.opts.searchable === true;
	}

	visible(): PickerItem[] {
		if (!this.searchable) return [...this.items];
		const q = this.query().trim().toLowerCase();
		if (!q) return [...this.items];
		const tokens = q.split(/\s+/);
		return this.items.filter(item => {
			const hay = `${item.label} ${item.detail ?? ""} ${item.id}`.toLowerCase();
			return tokens.every(token => hay.includes(token));
		});
	}

	setQuery(query: string, cursorAt: number): void {
		this.query.set(query);
		this.queryCursor.set(cursorAt);
		const visible = this.visible();
		if (!visible.some(item => item.id === this.selected())) this.selected.set(visible[0]?.id ?? null);
	}

	onKey(key: KeyEvent): boolean {
		if (!this.searchable || key.kind === "release") return false;
		if (key.id === "backspace") {
			const q = this.query();
			const c = this.queryCursor();
			if (c === 0) return true;
			this.setQuery(q.slice(0, c - 1) + q.slice(c), c - 1);
			return true;
		}
		const text = key.text;
		if (!text || key.id.startsWith("ctrl+") || key.id.startsWith("alt+") || text < " ") return false;
		const q = this.query();
		const c = this.queryCursor();
		this.setQuery(q.slice(0, c) + text + q.slice(c), c + text.length);
		return true;
	}

	submit(id: string | null): void {
		if (this.#finished) return;
		this.#finished = true;
		this.finish(id);
	}
}

class InputDialog {
	readonly kind = "input" as const;
	readonly id = nextId("dlg");
	readonly value: Signal<string>;
	readonly cursor: Signal<number>;
	#finished = false;

	constructor(
		readonly title: string,
		readonly placeholder: string | undefined,
		readonly multiline: boolean,
		readonly finish: (value: string | null) => void,
		initial = "",
	) {
		this.value = signal(initial);
		this.cursor = signal(initial.length);
	}

	submit(): void {
		if (this.#finished) return;
		this.#finished = true;
		this.finish(this.value());
	}

	cancel(): void {
		if (this.#finished) return;
		this.#finished = true;
		this.finish(null);
	}
}

// ─── Model hub (omp-style selector over Pi's models) ────────────────────────

function modelKey(m: { provider: string; id: string }): string {
	return `${m.provider}/${m.id}`;
}

function modelDisplayName(m: ModelInfo): string {
	return m.name || m.id;
}

function modelLevels(m: ModelInfo): string[] {
	const map = m.thinkingLevelMap as Record<string, unknown> | undefined;
	if (map && typeof map === "object") {
		return Object.keys(map).filter(level => map[level] !== null && map[level] !== undefined);
	}
	return m.reasoning ? ["low", "high", "max"] : [];
}

function costNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function modelPriceText(m: ModelInfo): string {
	const cost = m.cost as Record<string, unknown> | undefined;
	const input = costNumber(cost?.input);
	const output = costNumber(cost?.output);
	if (input === 0 && output === 0) return "free";
	return `$${input}/$${output}`;
}

function providerDisplayName(provider: string): string {
	const named = models().find(m => m.provider === provider)?.providerName;
	return typeof named === "string" && named ? named : provider;
}

function providerMark(provider: string): { text: string; seed: string; icon?: string } {
	const words = provider.split(/[-_\s.]+/).filter(word => word.length > 0);
	const text =
		words.length >= 2
			? `${words[0]!.charAt(0)}${words[1]!.charAt(0)}`.toUpperCase()
			: `${(words[0] ?? provider).slice(0, 2)}`.replace(/^./, ch => ch.toUpperCase());
	return { text, seed: provider, icon: `provider:${provider}` };
}

function rememberModel(key: string | null): void {
	if (!key) return;
	recentModels.set([key, ...recentModels().filter(item => item !== key)].slice(0, 8));
}

const MODEL_HUB_COLUMNS: readonly TspPickerColumn[] = [
	{ id: "ctx", head: "Ctx", format: "text", priority: 2 },
	{ id: "out", head: "Out", format: "text", priority: 1 },
	{ id: "price", head: "$/M", format: "text", priority: 2 },
];

const MODEL_HUB_ACTIONS: readonly TspPickerAction[] = [
	{ id: "confirm", label: "Switch", keys: ["enter"], primary: true },
	{ id: "cancel", label: "Close", keys: ["esc"], end: true },
];

/** Slider step labels, as in omp's model picker. */
const THINKING_STEP_LABELS: Readonly<Record<string, string>> = {
	auto: "Auto",
	off: "Off",
	minimal: "Min",
	low: "Low",
	medium: "Med",
	high: "High",
	xhigh: "XHigh",
	max: "Max",
	persistent: "Persistent",
};

/** The frozen ladder a model without its own effort levels shows, as in omp's model picker. */
const FROZEN_THINKING_STEPS: readonly string[] = ["off", "minimal", "low", "medium", "high"];

class ModelHubDialog {
	readonly kind = "modelhub" as const;
	readonly id = nextId("dlg");
	readonly query = signal("");
	readonly cursor = signal(0);
	readonly scope = signal("all");
	readonly selected: Signal<string | null>;
	/** The slider's pending level; null while untouched (each model shows the session's own). */
	readonly pendingThinking = signal<string | null>(null);
	readonly providers: readonly string[];
	readonly items: readonly TspPickerItem[];
	readonly scopes: readonly TspPickerScope[];
	#finished = false;

	constructor(
		readonly models: readonly ModelInfo[],
		readonly finish: (id: string | null, thinking?: string | null) => void,
		opts: { current?: string | null; initial?: string | null } = {},
	) {
		this.providers = [...new Set(models.map(m => m.provider))];
		const preferred = opts.initial ?? opts.current ?? (models[0] ? modelKey(models[0]) : null);
		this.selected = signal(
			preferred && models.some(m => modelKey(m) === preferred) ? preferred : models[0] ? modelKey(models[0]) : null,
		);
		this.items = models.map(model => {
			const levels = modelLevels(model);
			return {
				id: modelKey(model),
				label: modelDisplayName(model),
				mark: providerMark(model.provider),
				facts: {
					ctx: model.contextWindow ? formatTokens(model.contextWindow) : "—",
					out: model.maxTokens ? formatTokens(model.maxTokens) : "—",
					price: modelPriceText(model),
				},
				chips: levels.map(level => ({ text: level })),
				title: `${model.provider}/${model.id}`,
			};
		});
		const providerScopes: TspPickerScope[] = this.providers.map(provider => ({
			id: `provider:${provider}`,
			label: providerDisplayName(provider),
			mark: providerMark(provider),
			group: "Providers",
			count: models.filter(m => m.provider === provider).length,
		}));
		this.scopes = [
			{ id: "all", label: "All models", icon: "list", count: models.length },
			{ id: "recent", label: "Recent", icon: "clock", count: recentModels().filter(key => models.some(m => modelKey(m) === key)).length },
			...providerScopes,
		];
	}

	inScope(model: ModelInfo): boolean {
		const scope = this.scope();
		if (scope === "all") return true;
		if (scope === "recent") return recentModels().includes(modelKey(model));
		return scope === `provider:${model.provider}`;
	}

	visibleModels(): ModelInfo[] {
		const tokens = this.query().trim().toLowerCase().split(/\s+/).filter(Boolean);
		return this.models.filter(model => {
			if (!this.inScope(model)) return false;
			if (tokens.length === 0) return true;
			const hay = `${model.provider} ${model.id} ${model.name ?? ""} ${(model.input ?? []).join(" ")} ${model.reasoning ? "reasoning" : ""}`.toLowerCase();
			return tokens.every(token => hay.includes(token));
		});
	}

	selectedModel(): ModelInfo | undefined {
		const key = this.selected();
		return key ? this.models.find(model => modelKey(model) === key) : undefined;
	}

	/** The steps a model's slider offers: its own effort levels, else the frozen omp ladder. */
	sliderSteps(model: ModelInfo): readonly string[] {
		const levels = modelLevels(model);
		return levels.length > 0 ? levels : FROZEN_THINKING_STEPS;
	}

	/** The slider is frozen for a model with no effort of its own. */
	sliderDisabled(model: ModelInfo): string | undefined {
		if (modelLevels(model).length > 0) return undefined;
		return model.reasoning ? `${modelDisplayName(model)} picks its own effort` : `${modelDisplayName(model)} does not reason`;
	}

	/** The level a model's slider shows when nothing has been moved: the session's own, clamped to the model. */
	baseLevelFor(model: ModelInfo): string {
		const steps = this.sliderSteps(model);
		const current = thinkingLevel();
		if (steps.includes(current)) return current;
		return steps[0] ?? "off";
	}

	sliderValue(model: ModelInfo): string {
		const steps = this.sliderSteps(model);
		const pending = this.pendingThinking();
		if (pending !== null && steps.includes(pending)) return pending;
		return this.baseLevelFor(model);
	}

	pendingForSelected(): string | null {
		const model = this.selectedModel();
		const pending = this.pendingThinking();
		if (!model || pending === null) return null;
		if (this.sliderDisabled(model)) return null;
		return this.sliderSteps(model).includes(pending) ? pending : null;
	}

	stepThinking(delta: -1 | 1): void {
		const model = this.selectedModel();
		if (!model || this.sliderDisabled(model)) return;
		const steps = this.sliderSteps(model);
		const current = this.sliderValue(model);
		const index = Math.max(0, steps.indexOf(current));
		const next = steps[Math.max(0, Math.min(steps.length - 1, index + delta))];
		if (next !== undefined && next !== current) this.pendingThinking.set(next);
	}

	setThinkingLevelPending(value: string | undefined): void {
		const model = this.selectedModel();
		if (!model || this.sliderDisabled(model) || value === undefined) return;
		if (this.sliderSteps(model).includes(value)) this.pendingThinking.set(value);
	}

	order(): (string | { group: string; label: string; count: number })[] {
		const visible = this.visibleModels();
		const ids = new Set(visible.map(modelKey));
		const query = this.query().trim();
		if (query) {
			return [{ group: "matches", label: "Matches", count: visible.length }, ...visible.map(modelKey)];
		}
		const scope = this.scope();
		if (scope === "recent") {
			const recent = recentModels().filter(key => ids.has(key));
			return [{ group: "recent", label: "Recent", count: recent.length }, ...recent];
		}
		if (scope.startsWith("provider:")) {
			const provider = scope.slice("provider:".length);
			return [{ group: `provider:${provider}`, label: providerDisplayName(provider), count: visible.length }, ...visible.map(modelKey)];
		}
		const recent = recentModels().filter(key => ids.has(key));
		const rest = visible.filter(model => !recent.includes(modelKey(model)));
		const out: (string | { group: string; label: string; count: number })[] = [];
		if (recent.length > 0) {
			out.push({ group: "recent", label: "Recent", count: recent.length }, ...recent);
		}
		if (rest.length > 0) {
			out.push({ group: "all", label: "All models", count: rest.length }, ...rest.map(modelKey));
		}
		return out;
	}

	path(): string {
		const model = this.selectedModel();
		return model ? `${model.provider}/${model.id}` : "";
	}

	coerceSelection(): void {
		const visible = this.visibleModels();
		const selected = this.selected();
		if (!selected || !visible.some(model => modelKey(model) === selected)) {
			this.selected.set(visible[0] ? modelKey(visible[0]) : null);
		}
	}

	setQuery(query: string, cursorAt: number): void {
		this.query.set(query);
		this.cursor.set(cursorAt);
		this.coerceSelection();
	}

	select(id: string): void {
		if (this.visibleModels().some(model => modelKey(model) === id)) this.selected.set(id);
	}

	onKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		// ←/→ step the slider; the query keeps ⌥←/→ and ⌃←/→ for its caret (as in omp's model picker).
		if (key.id === "left" || key.id === "right") {
			this.stepThinking(key.id === "left" ? -1 : 1);
			return true;
		}
		if (key.id === "backspace") {
			const q = this.query();
			const c = this.cursor();
			if (c === 0) return true;
			this.setQuery(q.slice(0, c - 1) + q.slice(c), c - 1);
			return true;
		}
		if (key.id === "ctrl+u") {
			this.setQuery("", 0);
			return true;
		}
		const text = key.text;
		if (!text || key.id.startsWith("ctrl+") || key.id.startsWith("alt+") || text < " ") return false;
		const q = this.query();
		const c = this.cursor();
		this.setQuery(q.slice(0, c) + text + q.slice(c), c + text.length);
		return true;
	}

	action(act: string, value?: string): void {
		if (act === "scope" && value) {
			this.scope.set(value);
			this.coerceSelection();
			return;
		}
		if (act === "level") {
			this.setThinkingLevelPending(value);
			return;
		}
		if (act === "confirm") {
			this.submit(this.selected());
			return;
		}
		if (act === "cancel" || act === "close") {
			this.cancel();
		}
	}

	activate(id: string): void {
		this.select(id);
		this.submit(id);
	}

	/** Enter/Switch: apply the highlighted model and the pending thinking level. */
	submit(id: string | null): void {
		if (this.#finished) return;
		this.#finished = true;
		this.finish(id, this.pendingForSelected());
	}

	/** Esc/Close: a moved slider on the current model is kept, as omp's picker does. */
	cancel(): void {
		if (this.#finished) return;
		this.#finished = true;
		const selected = this.selectedModel();
		const current = stateModel();
		const keep =
			selected && current && modelKey(selected) === modelKey(current) ? this.pendingForSelected() : null;
		this.finish(null, keep);
	}
}

type DialogState = PickerDialog | ModelHubDialog | InputDialog;

function refocus(): void {
	const apply = (): void => {
		if (!surface) return;
		const d = dialog();
		if (!d) {
			if (editorNode) surface.focus(editorNode);
			return;
		}
		const node = d.kind === "input" ? dialogFieldNode : dialogPickNode;
		if (node) surface.focus(node);
	};
	apply();
	queueMicrotask(apply);
	setTimeout(apply, 25);
}

function openDialog(d: DialogState): void {
	dialogPickNode = null;
	dialogFieldNode = null;
	dialog.set(d);
	refocus();
}

function closeDialog(): void {
	dialog.set(null);
	refocus();
}

function openModelPicker(): void {
	const list = models();
	if (list.length === 0) {
		void refreshModels().then(() => {
			if (models().length > 0) openModelPicker();
			else addNotice("No models are configured in Pi (~/.pi/agent/models.json)", "warning");
		});
		return;
	}
	const current = stateModel();
	const currentKey = current ? modelKey(current) : null;
	const d = new ModelHubDialog(
		list,
		(id, thinking) => {
			closeDialog();
			if (id) {
				const active = stateModel();
				if (active && modelKey(active) === id) {
					if (thinking) void setThinkingLevel(thinking);
				} else {
					void setModelById(id, thinking ?? undefined);
				}
			} else if (thinking) {
				void setThinkingLevel(thinking);
			}
		},
		{ current: currentKey, initial: currentKey },
	);
	openDialog(d);
}

function openThinkingPicker(): void {
	const levels = thinkingLevels();
	if (levels.length === 0) {
		addNotice("This model has no thinking levels", "muted");
		return;
	}
	const items: PickerItem[] = levels.map(level => ({ id: level, label: level, current: level === thinkingLevel() }));
	const d = new PickerDialog(
		"Thinking",
		items,
		id => {
			closeDialog();
			if (id) void setThinkingLevel(id);
		},
		{ noun: "levels", selected: thinkingLevel(), current: [thinkingLevel()] },
	);
	openDialog(d);
}

function handleExtensionUi(rec: RpcRecord): void {
	const method = String(rec.method ?? "");
	const reply = (payload: Record<string, unknown>) => rpc.send({ type: "extension_ui_response", id: rec.id, ...payload });
	switch (method) {
		case "select": {
			const options: string[] = Array.isArray(rec.options) ? rec.options.map(String) : [];
			const items: PickerItem[] = options.map((option, index) => ({ id: String(index), label: option }));
			const d = new PickerDialog(
				String(rec.title ?? "Select"),
				items,
				choice => {
					closeDialog();
					if (choice === null) reply({ cancelled: true });
					else reply({ value: options[Number(choice)] });
				},
				{ noun: "options", searchable: items.length > 8 },
			);
			openDialog(d);
			return;
		}
		case "confirm": {
			const items: PickerItem[] = [
				{ id: "yes", label: "Yes" },
				{ id: "no", label: "No" },
			];
			const d = new PickerDialog(
				String(rec.title ?? "Confirm"),
				items,
				choice => {
					closeDialog();
					if (choice === null) reply({ cancelled: true });
					else reply({ confirmed: choice === "yes" });
				},
				{ noun: "choices", selected: "yes", message: typeof rec.message === "string" ? rec.message : undefined },
			);
			openDialog(d);
			return;
		}
		case "input": {
			const d = new InputDialog(String(rec.title ?? "Input"), typeof rec.placeholder === "string" ? rec.placeholder : undefined, false, value => {
				closeDialog();
				if (value === null) reply({ cancelled: true });
				else reply({ value });
			});
			openDialog(d);
			return;
		}
		case "editor": {
			const d = new InputDialog(String(rec.title ?? "Edit"), undefined, true, value => {
				closeDialog();
				if (value === null) reply({ cancelled: true });
				else reply({ value });
			}, typeof rec.prefill === "string" ? rec.prefill : "");
			openDialog(d);
			return;
		}
		case "notify": {
			const text = String(rec.message ?? "");
			if (!text) return;
			showToast(text);
			addNotice(text, rec.notifyType === "error" ? "error" : rec.notifyType === "warning" ? "warning" : "muted");
			return;
		}
		case "setStatus": {
			const map = { ...extStatus() };
			const key = String(rec.statusKey ?? "status");
			if (typeof rec.statusText === "string" && rec.statusText) map[key] = rec.statusText;
			else delete map[key];
			extStatus.set(map);
			return;
		}
		case "setWidget": {
			const map = { ...extWidgets() };
			const key = String(rec.widgetKey ?? "widget");
			if (Array.isArray(rec.widgetLines)) map[key] = rec.widgetLines.map(String);
			else delete map[key];
			extWidgets.set(map);
			return;
		}
		case "setTitle": {
			if (typeof rec.title === "string") {
				try {
					host?.driver.setTitle(rec.title);
				} catch {
					// a terminal without title support
				}
			}
			return;
		}
		case "set_editor_text": {
			const text = String(rec.text ?? "");
			draft.set(text);
			cursor.set(text.length);
			return;
		}
	}
}

// ─── Slash commands & submission ────────────────────────────────────────────

async function handleSlash(input: string): Promise<boolean> {
	const body = input.slice(1).trim();
	const space = body.search(/\s/);
	const cmd = (space < 0 ? body : body.slice(0, space)).toLowerCase();
	const arg = space < 0 ? "" : body.slice(space + 1).trim();
	switch (cmd) {
		case "help":
		case "?":
			addNotice(HELP_TEXT);
			return true;
		case "model":
			if (!arg) openModelPicker();
			else await switchModelPattern(arg);
			return true;
		case "thinking":
			if (!arg) openThinkingPicker();
			else await setThinkingLevel(arg);
			return true;
		case "new":
			await newSession();
			return true;
		case "compact":
			await compactContext(arg);
			return true;
		case "abort":
		case "stop":
			await abortRun();
			return true;
		case "export":
			await exportHtml();
			return true;
		case "session":
		case "status":
			await refreshStats();
			addNotice(sessionInfo());
			return true;
		case "name":
			if (!arg) {
				addNotice("Usage: /name <name>", "warning");
				return true;
			}
			{
				const res = await safeCommand({ type: "set_session_name", name: arg });
				if (res?.success) {
					sessionName.set(arg);
					addNotice(`Session renamed to ${arg}`, "muted");
				} else if (res) addNotice(`Pi: ${res.error ?? "cannot rename session"}`, "error");
			}
			return true;
		case "quit":
		case "exit":
			void shutdown(0);
			return true;
		default:
			return false;
	}
}

async function runShell(command: string): Promise<void> {
	const tool = makeTool(nextId("bash"), "bash", { command }, "running");
	addEntry(tool);
	const res = await safeCommand({ type: "bash", command }, 300_000);
	if (!res) {
		tool.status.set("error");
		return;
	}
	if (res.success) {
		const output = typeof res.data?.output === "string" ? res.data.output : "";
		tool.output.set(output);
		if (typeof res.data?.exitCode === "number") tool.exit.set(res.data.exitCode);
		tool.status.set(res.data?.cancelled || (typeof res.data?.exitCode === "number" && res.data.exitCode !== 0) ? "error" : "done");
	} else {
		tool.output.set(res.error ?? "bash failed");
		tool.status.set("error");
	}
	await refreshStats();
}

async function submitDraft(text: string): Promise<void> {
	const message = text.trim();
	if (!message) {
		draft.set("");
		cursor.set(0);
		return;
	}
	draft.set("");
	cursor.set(0);
	if (message.startsWith("/")) {
		if (await handleSlash(message)) return;
	}
	if (message.startsWith("!") && message.length > 1) {
		await runShell(message.slice(1));
		return;
	}
	await sendPrompt(message);
}

function editField(text: Signal<string>, caret: Signal<number>, event: { from: number; to: number; text: string; cursor: number; len: number }): boolean {
	const value = text();
	if (event.len !== value.length) return false;
	if (event.from === event.to && event.text === "") {
		if (event.cursor !== caret()) caret.set(event.cursor);
		return true;
	}
	const next = value.slice(0, event.from) + event.text + value.slice(event.to);
	text.set(next);
	caret.set(Math.max(0, Math.min(next.length, event.cursor)));
	return true;
}

function composerKey(key: KeyEvent): boolean {
	if (key.kind === "release") return false;
	if (key.id === "enter") {
		// ctrl+j arrives as a bare LF: the editor's new-line key, not submit.
		if (key.raw === "\n") return false;
		const text = draft();
		if (text.trim()) void submitDraft(text);
		return true;
	}
	if (key.id === "escape") {
		if (running()) {
			void abortRun();
			return true;
		}
		return false;
	}
	if (key.id === "ctrl+c") {
		if (running()) {
			void abortRun();
			return true;
		}
		return false;
	}
	if (key.id === "ctrl+d" && draft() === "") {
		void shutdown(0);
		return true;
	}
	return false;
}

// ─── Rendering ──────────────────────────────────────────────────────────────

const span = (t: string, s?: string) => (s ? { t, s } : { t });

function modelLabel(): string {
	const m = stateModel();
	if (!m) return "no model";
	return m.name ?? m.id;
}

function modelTitle(): string {
	const m = stateModel();
	if (!m) return "No model selected";
	return `${m.provider}/${m.id}${m.contextWindow ? ` · ${formatTokens(m.contextWindow)} context` : ""}`;
}

function thinkingLabel(): string {
	const level = thinkingLevel();
	return `thinking: ${level}`;
}

function ctxPercent(): number | null {
	const usage = stats()?.contextUsage;
	if (!usage || usage.percent === null || usage.percent === undefined) return null;
	return Math.max(0, Math.min(1, (usage.tokens ?? 0) / Math.max(1, usage.contextWindow) || usage.percent / 100));
}

function contextPercentText(): string {
	const usage = stats()?.contextUsage;
	if (!usage || usage.percent === null || usage.percent === undefined) return "0%";
	const percent = usage.percent;
	return `${percent >= 10 ? Math.round(percent) : Math.round(percent * 10) / 10}%`;
}

function ctxWindowText(): string {
	const usage = stats()?.contextUsage;
	const window = usage?.contextWindow ?? stateModel()?.contextWindow ?? 0;
	return window > 0 ? formatTokens(window) : "";
}

function shortPath(path: string): string {
	const home = process.env.HOME ?? process.env.USERPROFILE;
	if (home && (path === home || path.startsWith(home + "/") || path.startsWith(home + "\\"))) {
		return `~${path.slice(home.length)}`;
	}
	return path;
}

function queuedLabel(): string | null {
	const q = queueState();
	const count = q.steering.length + q.followUp.length;
	return count > 0 ? `${count} queued` : null;
}

function workingSummary(): string {
	const text = workingText();
	if (text) return text;
	return running() ? "Working…" : "";
}

function modelLabelSpan(): JSXNode {
	return <text spans={[{ t: modelLabel(), s: "strong" }]} wrap="none" />;
}

function ModelHubLevel(d: ModelHubDialog): TspPickerLevel | null {
	const model = d.selectedModel();
	if (!model) return null;
	const disabled = d.sliderDisabled(model);
	const steps = d.sliderSteps(model);
	return {
		label: "Thinking",
		icon: "brain",
		detail: modelKey(model),
		steps: steps.map(step => ({ id: step, label: THINKING_STEP_LABELS[step] ?? step })),
		value: d.sliderValue(model),
		keys: ["left", "right"],
		...(disabled ? { disabled } : {}),
	};
}

function ModelHubPreview(props: { d: ModelHubDialog }): JSXNode {
	const d = props.d;
	return (
		<col key="preview" gap="sm">
			{() => {
				const model = d.selectedModel();
				if (!model) return <text spans={[{ t: "No model selected", s: "muted" }]} />;
				const current = stateModel();
				const isCurrent = Boolean(current && modelKey(current) === modelKey(model));
				const levels = modelLevels(model);
				const cost = model.cost as Record<string, unknown> | undefined;
				const inputPrice = costNumber(cost?.input);
				const outputPrice = costNumber(cost?.output);
				const cacheRead = costNumber(cost?.cacheRead);
				const facts: { k: TspText; v: TspText }[] = [
					{ k: [{ s: "muted", t: "Provider" }], v: [{ s: "mono", t: providerDisplayName(model.provider) }] },
					{
						k: [{ s: "muted", t: "Context" }],
						v: [{ s: "mono", t: model.contextWindow ? model.contextWindow.toLocaleString("en-US") : "—" }],
					},
					{
						k: [{ s: "muted", t: "Max output" }],
						v: [{ s: "mono", t: model.maxTokens ? model.maxTokens.toLocaleString("en-US") : "—" }],
					},
					{
						k: [{ s: "muted", t: "Price" }],
						v: [
							{
								s: "mono",
								t:
									inputPrice === 0 && outputPrice === 0
										? "free"
										: `$${inputPrice} in · $${outputPrice} out / M${cacheRead ? ` · $${cacheRead} cache` : ""}`,
							},
						],
					},
					{ k: [{ s: "muted", t: "Input" }], v: [{ s: "mono", t: (model.input ?? ["text"]).join(" · ") }] },
					{ k: [{ s: "muted", t: "Reasoning" }], v: [{ s: "mono", t: model.reasoning ? "yes" : "no" }] },
				];
				return (
					<col gap="sm">
						<text role="omp.picker.title" spans={[{ t: modelDisplayName(model), s: "strong" }]} wrap="word" />
						<text
							spans={[{ t: modelKey(model), s: "mono muted" }]}
							actions={{ click: "copy" }}
							title="Copy model id"
							truncate="middle"
						/>
						<row gap="xs" wrap>
							{isCurrent ? <badge text="current" tone="success" /> : null}
							{model.reasoning ? <badge text="reasoning" /> : null}
							{(model.input ?? []).includes("image") ? <badge text="vision" /> : null}
						</row>
						<kv items={facts} />
						{levels.length > 0 ? (
							<section head="Thinking levels">
								<row gap="xs" wrap>
									{levels.map(level => (
										<badge
											key={level}
											text={level}
											tone={level === d.sliderValue(model) ? "accent" : undefined}
										/>
									))}
								</row>
							</section>
						) : null}
						<text
							spans={[
								{
									t: isCurrent
										? `Current model · thinking ${d.sliderValue(model)}`
										: `↵ Switch to this model${
												d.pendingForSelected() ? ` · thinking ${d.pendingForSelected()}` : ""
											}`,
									s: "dim",
								},
							]}
							wrap="word"
						/>
					</col>
				);
			}}
		</col>
	);
}

function ModelHubView(props: { d: ModelHubDialog }): JSXNode {
	const d = props.d;
	return (
		<picker
			key={d.id}
			title="Models"
			subtitle={() => `${d.models.length} configured in Pi`}
			icon="cpu"
			noun="models"
			size="lg"
			layout="rows"
			preview="side"
			scopeStyle="rail"
			search="head"
			placeholder="Search models…"
			query={() => d.query()}
			cursor={() => d.cursor()}
			scopes={() => d.scopes as unknown as TspPickerScope[]}
			scope={() => d.scope()}
			columns={() => MODEL_HUB_COLUMNS as unknown as TspPickerColumn[]}
			items={() => d.items as unknown as TspPickerItem[]}
			order={() => d.order() as never}
			selected={() => d.selected()}
			current={() => {
				const model = stateModel();
				return model ? [modelKey(model)] : [];
			}}
			total={() => d.models.length}
			state="ready"
			empty="No models match this search"
			propKey="model-hub"
			level={() => {
				const level = ModelHubLevel(d);
				return level as unknown as TspPickerLevel | null;
			}}
			actions={() => MODEL_HUB_ACTIONS as unknown as TspPickerAction[]}
			onKey={key => d.onKey(key)}
			onSelect={id => d.select(String(id))}
			onActivate={id => d.activate(String(id))}
			onAction={(act, event) => d.action(act, event.value)}
			ref={(node: UiNode) => {
				dialogPickNode = node;
			}}
		>
			<ModelHubPreview d={d} />
		</picker>
	);
}

function DialogView(props: { d: DialogState }): JSXNode {
	const d = props.d;
	if (d.kind === "modelhub") return <ModelHubView d={d} />;
	if (d.kind === "picker") {
		const current = d.opts.current;
		dbg(`DialogView picker ${d.title} items=${JSON.stringify(d.visible())} selected=${JSON.stringify(d.selected())} searchable=${d.searchable}`);
		return (
			<picker
				key={d.id}
				title={d.title}
				subtitle={d.opts.message}
				noun={d.opts.noun}
				size="md"
				layout="rows"
				preview="none"
				state="ready"
				items={() => d.visible() as unknown as TspPickerItem[]}
				selected={() => d.selected()}
				query={() => (d.searchable ? d.query() : null)}
				cursor={() => (d.searchable ? d.queryCursor() : undefined)}
				placeholder={d.searchable ? (d.opts.placeholder ?? "Search…") : undefined}
				current={current}
				confirm={null}
				actions={PICKER_ACTIONS as TspPickerAction[]}
				onKey={key => d.onKey(key)}
				onSelect={id => d.selected.set(String(id))}
				onActivate={id => d.submit(String(id))}
				onAction={act => {
					if (act === "confirm") {
						const selected = d.selected();
						if (selected) d.submit(selected);
					} else if (act === "close" || act === "cancel") {
						d.submit(null);
					}
				}}
				ref={(node: UiNode) => {
					dialogPickNode = node;
				}}
			/>
		);
	}
	const onFieldKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		if (key.id === "escape") {
			d.cancel();
			return true;
		}
		if (key.id === "enter" && !key.id.includes("+")) {
			d.submit();
			return true;
		}
		return false;
	};
	return (
		<overlay key={d.id} anchor="center" size="md" modal head={d.title}>
			<col
				gap="sm"
				onAction={act => {
					if (act === "dialog-ok") d.submit();
					else if (act === "dialog-cancel") d.cancel();
				}}
			>
				{d.multiline ? (
					<editor
						key="field"
						text={() => d.value()}
						cursor={() => d.cursor()}
						placeholder={d.placeholder}
						maxLines={10}
						onEdit={event => editField(d.value, d.cursor, event)}
						onKey={onFieldKey}
						ref={(node: UiNode) => {
							dialogFieldNode = node;
						}}
					/>
				) : (
					<input
						key="field"
						text={() => d.value()}
						cursor={() => d.cursor()}
						placeholder={d.placeholder}
						onEdit={event => editField(d.value, d.cursor, event)}
						onKey={onFieldKey}
						ref={(node: UiNode) => {
							dialogFieldNode = node;
						}}
					/>
				)}
				<row gap="sm" justify="end">
					<button text="Cancel" variant="quiet" size="sm" keys={["esc"]} actions={{ click: "dialog-cancel" }} />
					<button text="OK" variant="primary" size="sm" keys={["enter"]} actions={{ click: "dialog-ok" }} />
				</row>
			</col>
		</overlay>
	);
}

function EntryView(props: { e: Entry }): JSXNode {
	const e = props.e;
	switch (e.kind) {
		case "user":
			return (
				<card key={e.id} role="omp.user" tone="user">
					<md key="body" text={e.text} />
					{e.images > 0 ? (
						<text key="images" spans={[{ t: `${e.images} image${e.images === 1 ? "" : "s"} attached`, s: "dim" }]} />
					) : null}
				</card>
			);
		case "assistant":
			return (
				<col key={e.id} role="omp.assistant" gap="sm">
					{() => {
						if (!e.thinking()) return null;
						if (!e.workThought()) {
							// A thought-only answer: its own collapsible section, so clicking its head
							// expands and folds the reasoning (a single thought step never does in the
							// work fold).
							return (
								<section
									key="thought-own"
									role="pi.thought"
									head={() =>
										e.streaming() && !e.text()
											? [{ t: "Thinking…", s: "muted" }]
											: [{ t: "Thought", s: "muted" }]
									}
									collapsible
									collapsed={() => e.thoughtCollapsed()}
									onToggle={collapsed => e.thoughtCollapsed.set(collapsed)}
								>
									<md key="body" text={() => e.thinking()} stream={() => e.streaming() && !e.text()} />
								</section>
							);
						}
						return (
							<section
								key="thought"
								role={() => (e.streaming() && !e.text() ? "omp.thinking.live" : "omp.thinking")}
								collapsible
								collapsed={() => e.thoughtCollapsed()}
								onToggle={collapsed => e.thoughtCollapsed.set(collapsed)}
							>
								{() =>
									e.streaming() && !e.text() ? (
										<row key="head" gap="sm" align="center">
											<spinner key="spin" style="starburst" role="omp.thinking.spin" />
											<text key="label" spans={[{ t: "Thinking…", s: "muted" }]} />
										</row>
									) : (
										<text key="head" spans={[{ t: "Thought", s: "muted" }]} />
									)
								}
								<md key="body" text={() => e.thinking()} stream={() => e.streaming() && !e.text()} />
							</section>
						);
					}}
					{() => (e.text() ? <md key="body" text={() => e.text()} stream={() => e.streaming()} /> : null)}
					{() =>
						e.streaming() && !e.text() && !e.thinking() ? (
							<spinner key="wait" style="starburst" label="Thinking…" />
						) : null
					}
					{() =>
						e.stopReason() === "aborted" && !e.streaming() ? (
							<text key="aborted" role="omp.assistant.abort" spans={[{ t: "Interrupted", s: "error" }]} />
						) : null
					}
					{() =>
						e.error() ? (
							<col key="error" gap="xs">
								<text spans={[{ t: "Error", s: "error strong" }]} />
								<text spans={[{ t: e.error() ?? "", s: "error" }]} wrap="word" />
							</col>
						) : null
					}
				</col>
			);
		case "tool":
			return (
				<tool
					key={e.id}
					role={`omp.tool.${e.name}`}
					name={e.name}
					title={e.title}
					target={() => e.target()}
					targetKind={e.targetKind}
					status={() => e.status()}
					took={() => e.duration()}
					exit={() => e.exit()}
					collapsible
					collapsed={() => e.collapsed()}
					preview={{ lines: 12 }}
					onToggle={collapsed => e.collapsed.set(collapsed)}
				>
					{() => {
						const output = e.output();
						if (!output) return null;
						return (
							<ansi
								key="output"
								role={`omp.tool.${e.name}.output`}
								text={() => e.output()}
								follow={true}
								preview={{ lines: 20 }}
							/>
						);
					}}
				</tool>
			);
		case "notice":
			return (
				<col key={e.id} role="omp.notice" chatPart="notice">
					<text spans={() => [{ t: e.text(), s: e.tone() ?? "muted" }]} wrap="word" />
				</col>
			);
	}
}

function WelcomeView(): JSXNode {
	const version = piVersion();
	return (
		<col key="welcome" role="omp.welcome.block">
			<spacer key="space-top" size="sm" />
			<card key="welcome" role="omp.welcome">
				<row key="lockup" role="omp.welcome.lockup" align="center" gap="md">
					<col key="mark" role="omp.welcome.mark">
						<text key="wordmark" role="omp.welcome.wordmark" spans={[{ t: "pi", s: "strong" }]} wrap="none" />
						<text
							key="version"
							role="omp.welcome.version"
							spans={version ? [{ t: `v${version}`, s: "mono" }] : []}
							wrap="none"
						/>
					</col>
				</row>
				<row key="tip" role="omp.welcome.tip" align="start" gap="sm">
					<icon key="tip-icon" role="omp.welcome.tip-icon" name="lightbulb" />
					<text
						key="tip-text"
						role="omp.welcome.tip-text"
						spans={() => [{ t: `${modelLabel()} · ${shortPath(cwd)}`, s: "dim" }]}
						wrap="word"
					/>
				</row>
			</card>
			<spacer key="space-bottom" size="sm" />
		</col>
	);
}

function handleDockAction(act: string, event: { value?: string }): void {
	const name = act.includes("=") ? act.slice(0, act.indexOf("=")) : act;
	if (name === "model") openModelPicker();
	else if (name === "thinking") openThinkingPicker();
	else if (name === "abort") void abortRun();
	else if (name === "submit") {
		const text = draft();
		if (text.trim()) void submitDraft(text);
	} else if (name === "context") {
		void refreshStats().then(() => addNotice(sessionInfo()));
	}
}

function buildSurface(): ReturnType<typeof createSurface> {
	return createSurface(() => ({
		main: (
			<>
				<WelcomeView />
				<For each={entries}>{e => <EntryView e={e} />}</For>
			</>
		),
		dock: (
			<col key="dock">
				{() => {
					const map = extWidgets();
					const keys = Object.keys(map);
					if (keys.length === 0) return null;
					return (
						<col key="widgets" role="omp.hud" gap="xs">
							{keys.flatMap(key =>
								(map[key] ?? []).map((line, index) => <text key={`${key}-${index}`} spans={[{ t: line, s: "muted" }]} />),
							)}
						</col>
					);
				}}
				{() => {
					const q = queuedLabel();
					if (!running() && !q) return null;
					return (
						<row key="working" role="omp.hud.activity" chatPart="working" align="center" gap="sm">
							{running() ? <spinner key="spin" style="dots" label={() => workingSummary()} /> : null}
							{q ? <text key="queue" spans={[{ t: q, s: "dim" }]} /> : null}
						</row>
					);
				}}
				{() => {
					const map = extStatus();
					const keys = Object.keys(map);
					if (keys.length === 0) return null;
					return (
						<row key="ext-status" gap="sm" wrap>
							{keys.map(key => (
								<text key={key} spans={[{ t: map[key] ?? "", s: "dim" }]} />
							))}
						</row>
					);
				}}
				<col
					key="composer"
					role="omp.editor"
					composerPart="composer"
					gap="sm"
					onAction={(act, event) => handleDockAction(act, event as { value?: string })}
				>
					<meter
						key="context"
						role="omp.composer.context"
						style="bar"
						value={() => ctxPercent()}
						label={() => contextPercentText()}
						total={() => ctxWindowText()}
						thresholds={{ warn: 0.7, bad: 0.85 }}
						actions={{ click: "context" }}
					/>
					<row key="line" role="omp.composer.line" align="start" gap="sm">
						<editor
							key="input"
							grow={1}
							ref={(node: UiNode) => {
								editorNode = node;
							}}
							text={() => draft()}
							cursor={() => cursor()}
							placeholder="What are we cooking?"
							maxLines={8}
							sendable={() => true}
							onEdit={event => editField(draft, cursor, event)}
							onSend={text => {
								void submitDraft(text);
							}}
							onKey={key => composerKey(key)}
						/>
					</row>
					<row key="bar" role="omp.composer.bar" align="center" gap="sm">
						<row
							key="model"
							role="omp.composer.model"
							align="center"
							gap="xs"
							title={() => modelTitle()}
							actions={{ click: "model" }}
						>
							{() =>
								thinkingLevels().length > 0 ? (
									<effort
										key="effort"
										role="omp.composer.model.effort"
										level={() => thinkingLevel()}
										levels={() => thinkingLevels()}
										title="Thinking level (/thinking)"
										actions={{ click: "thinking" }}
									/>
								) : (
									<icon key="icon" name="model" />
								)
							}
							<text key="name" spans={() => [{ t: modelLabel(), s: "strong" }]} wrap="none" />
							<icon key="chev" name="chev" />
						</row>
						<text
							key="cwd"
							role="omp.composer.fact"
							spans={() => [{ t: shortPath(cwd), s: "dim" }]}
							truncate="end"
						/>
						<row key="extras" grow={1} />
						{() =>
							running() ? (
								<text
									key="stop"
									role="omp.composer.stop"
									text="Stop"
									tone="error"
									title="Stop  esc"
									actions={{ click: "abort" }}
								/>
							) : (
								<kbd
									key="send"
									role="omp.composer.send"
									keys={["enter"]}
									title="Send  ⏎"
									actions={{ click: "submit" }}
								/>
							)
						}
					</row>
				</col>
			</col>
		),
		layer: (
			<>
				{() => {
					const d = dialog();
					return d ? <DialogView d={d} /> : null;
				}}
				{() => {
					const t = toast();
					return t ? <toast key="toast" text={t.text} sub={t.sub} ttl={3500} /> : null;
				}}
			</>
		),
	}));
}

// ─── Event loop ─────────────────────────────────────────────────────────────

function handleRecord(rec: RpcRecord): void {
	if (rec.type === "response") return;
	if (rec.type === "extension_ui_request") {
		handleExtensionUi(rec);
		return;
	}
	switch (rec.type) {
		case "agent_start":
			running.set(true);
			workingText.set("Thinking…");
			return;
		case "turn_start":
			if (running() && !workingText()) workingText.set("Thinking…");
			return;
		case "message_start": {
			const msg = rec.message;
			if (!msg) return;
			if (msg.role === "user") {
				liveTurnHasTools = false;
				addUser(contentText(msg.content), contentImages(msg.content));
			} else if (msg.role === "assistant") {
				liveBlocks = new Map();
				liveAssistant = addAssistant({ streaming: true, workThought: liveTurnHasTools });
			}
			return;
		}
		case "message_update": {
			if (!liveAssistant) return;
			const ev = rec.assistantMessageEvent;
			if (!ev) return;
			const index = typeof ev.contentIndex === "number" ? ev.contentIndex : 0;
			switch (ev.type) {
				case "text_start":
					liveBlocks.set(index, { type: "text", text: "" });
					break;
				case "thinking_start":
					liveBlocks.set(index, { type: "thinking", text: "" });
					break;
				case "text_delta":
				case "thinking_delta": {
					const block = liveBlocks.get(index) ?? { type: ev.type === "text_delta" ? "text" : "thinking", text: "" };
					block.text += typeof ev.delta === "string" ? ev.delta : "";
					liveBlocks.set(index, block);
					recombineLive();
					break;
				}
				case "text_end":
				case "thinking_end": {
					if (typeof ev.content === "string") {
						const block = liveBlocks.get(index) ?? { type: ev.type === "text_end" ? "text" : "thinking", text: "" };
						block.text = ev.content;
						liveBlocks.set(index, block);
						recombineLive();
					}
					break;
				}
			}
			return;
		}
		case "message_end": {
			const msg = rec.message;
			if (!msg) return;
			if (msg.role === "assistant" && liveAssistant) {
				const parsed = splitAssistantContent(msg.content);
				if (parsed.text) liveAssistant.text.set(parsed.text);
				if (parsed.thinking) liveAssistant.thinking.set(parsed.thinking);
				liveAssistant.streaming.set(false);
				liveAssistant.stopReason.set(typeof msg.stopReason === "string" ? msg.stopReason : undefined);
				if (msg.stopReason === "error" && typeof msg.errorMessage === "string") liveAssistant.error.set(msg.errorMessage);
				if (parsed.toolCalls.length > 0) {
					liveTurnHasTools = true;
					liveAssistant.workThought.set(true);
				}
				liveAssistant = null;
				liveBlocks.clear();
			} else if (msg.role === "toolResult") {
				const tool = toolByCallId.get(String(msg.toolCallId ?? ""));
				if (tool) {
					tool.output.set(contentText(msg.content) || resultText(msg));
					tool.status.set(msg.isError ? "error" : "done");
					const exit = resultExit(msg);
					if (exit !== undefined) tool.exit.set(exit);
				}
			}
			return;
		}
		case "tool_execution_start": {
			liveTurnHasTools = true;
			const callId = String(rec.toolCallId ?? nextId("call"));
			const tool = makeTool(callId, String(rec.toolName ?? "tool"), rec.args, "running");
			toolByCallId.set(callId, tool);
			addEntry(tool);
			workingText.set(`Running ${tool.title}…`);
			return;
		}
		case "tool_execution_update": {
			const tool = toolByCallId.get(String(rec.toolCallId ?? ""));
			if (!tool) return;
			const output = resultText(rec.partialResult);
			if (output) tool.output.set(output);
			return;
		}
		case "tool_execution_end": {
			const callId = String(rec.toolCallId ?? "");
			let tool = toolByCallId.get(callId);
			if (!tool) {
				tool = makeTool(callId, String(rec.toolName ?? "tool"), rec.args, "running");
				toolByCallId.set(callId, tool);
				addEntry(tool);
			}
			const output = resultText(rec.result);
			if (output) tool.output.set(output);
			tool.status.set(rec.isError ? "error" : "done");
			if (typeof rec.durationMs === "number") tool.duration.set(rec.durationMs);
			const exit = resultExit(rec.result);
			if (exit !== undefined) tool.exit.set(exit);
			workingText.set("Thinking…");
			void refreshStats();
			return;
		}
		case "agent_end":
			return;
		case "agent_settled": {
			running.set(false);
			workingText.set(null);
			liveAssistant = null;
			liveBlocks.clear();
			queueState.set({ steering: [], followUp: [] });
			if (rec.aborted === true) addNotice("Run aborted", "muted");
			void refreshState();
			void refreshStats();
			return;
		}
		case "queue_update": {
			queueState.set({
				steering: Array.isArray(rec.steering) ? rec.steering.map(String) : [],
				followUp: Array.isArray(rec.followUp) ? rec.followUp.map(String) : [],
			});
			return;
		}
		case "thinking_level_changed": {
			if (typeof rec.level === "string") thinkingLevel.set(rec.level);
			return;
		}
		case "session_info_changed": {
			sessionName.set(typeof rec.name === "string" ? rec.name : undefined);
			return;
		}
		case "compaction_start": {
			workingText.set("Compacting…");
			return;
		}
		case "compaction_end": {
			if (rec.errorMessage) addNotice(`Compaction failed: ${rec.errorMessage}`, "error");
			else if (rec.result) {
				const before = typeof rec.result.tokensBefore === "number" ? formatTokens(rec.result.tokensBefore) : "?";
				const after = typeof rec.result.estimatedTokensAfter === "number" ? formatTokens(rec.result.estimatedTokensAfter) : "?";
				addNotice(`Context compacted: ${before} → ${after} tokens`, "muted");
			} else if (rec.aborted) addNotice("Compaction aborted", "muted");
			if (!running()) workingText.set(null);
			void refreshStats();
			return;
		}
		case "auto_retry_start": {
			addNotice(
				`Retrying (${rec.attempt ?? "?"}/${rec.maxAttempts ?? "?"})${rec.errorMessage ? `: ${rec.errorMessage}` : ""}`,
				"warning",
			);
			running.set(true);
			workingText.set("Retrying…");
			return;
		}
		case "auto_retry_end": {
			if (rec.success === false) addNotice(`Retry failed${rec.finalError ? `: ${rec.finalError}` : ""}`, "error");
			return;
		}
		case "extension_error": {
			addNotice(`Extension error${rec.extensionPath ? ` (${rec.extensionPath})` : ""}: ${rec.error ?? "unknown"}`, "error");
			return;
		}
	}
}

// ─── Startup / shutdown ─────────────────────────────────────────────────────

async function shutdown(code: number): Promise<void> {
	if (SHUTDOWN.value) return;
	SHUTDOWN.value = true;
	try {
		await host?.stop();
	} catch {
		// ignore
	}
	try {
		await rpc?.close();
	} catch {
		// ignore
	}
	process.exit(code);
}

export async function startApp(parsed: ParsedArgs): Promise<void> {
	dbg(`startApp args=${JSON.stringify(parsed)}`);
	const pi = resolvePi();
	rpc = new PiRpc(pi, ["--mode", "rpc", ...parsed.childArgs], cwd);
	rpc.onEvent(handleRecord);
	rpc.onExit((code, signal) => {
		if (SHUTDOWN.value) return;
		running.set(false);
		if (signal || code !== 0) {
			addNotice(`Pi exited (${code ?? signal ?? "?"})`, "error");
		}
		// Leave the last screen readable; the user can quit or restart.
		workingText.set(null);
	});

	surface = buildSurface();
	await startHost({
		surface,
		theme: currentTheme,
		title: "pi",
		surfaceTitle: "Pi",
		role: "omp.session",
		version: piVersion(),
		onKey: key => {
			if (key.kind === "release") return false;
			const d = dialog();
			if (d) {
				if (key.id === "escape") {
					if (d.kind === "picker") d.submit(null);
					else d.cancel();
					return true;
				}
				return false;
			}
			if (key.id === "escape" && running()) {
				void abortRun();
				return true;
			}
			if (key.id === "ctrl+d" && draft() === "") {
				void shutdown(0);
				return true;
			}
			return false;
		},
	});
	if (draft() === "" && !dialog()) {
		if (editorNode) surface.focus(editorNode);
	}

	await refreshState();
	const initialModel = stateModel();
	if (initialModel) rememberModel(modelKey(initialModel));
	await Promise.all([refreshModels(), refreshThinkingLevels(), refreshStats()]);
	const history = await safeCommand({ type: "get_messages" });
	if (history?.success && Array.isArray(history.data?.messages)) {
		const restored = historyEntries(history.data.messages as unknown[]);
		if (restored.length > 0) entries.set(restored);
	}
	if (parsed.prompt) {
		await sendPrompt(parsed.prompt);
	}
}

export function stopApp(): void {
	void shutdown(0);
}

// Keep reactive helpers referenced for tree-shaking clarity in bundlers.
void computed;
void createRoot;
void effect;
