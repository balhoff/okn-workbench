import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";

type JsonObject = Record<string, any>;

interface ArtifactRef {
	path: string;
	sha256: string;
	bytes: number;
}

interface TraceStep {
	id: string;
	tool_call_id: string;
	tool_name: string;
	operation: string;
	status: "running" | "ok" | "error";
	started_at: string;
	ended_at?: string;
	input_ref?: string;
	input_sha256?: string;
	input_bytes?: number;
	output_ref?: string;
	output_sha256?: string;
	output_bytes?: number;
	graph?: string;
	graphs?: string[];
	columns?: string[];
	row_count?: number;
	result_summary?: JsonObject;
	error?: string;
}

interface TraceManifest {
	version: "0.1";
	run_id: string;
	question?: string;
	created_at: string;
	updated_at: string;
	status: "active" | "stopped";
	mode: "passive";
	cwd: string;
	steps: TraceStep[];
}

interface PendingStep {
	stepId: string;
	operation: string;
	startedAt: string;
}

interface TraceState {
	baseDir?: string;
	activeRunId?: string;
	lastRunId?: string;
	manifest?: TraceManifest;
	stepSeq: number;
	pending: Map<string, PendingStep>;
	writeQueue: Promise<void>;
}

const TRACE_CUSTOM_TYPE = "okn-trace";
const TRACE_DIR = join(".pi", "okn-traces");

function nowIso(): string {
	return new Date().toISOString();
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function sanitizeSegment(value: string): string {
	const cleaned = value
		.toLowerCase()
		.replace(/[^a-z0-9_.-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80);
	return cleaned || "step";
}

function createRunId(): string {
	const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
	return `okn-${stamp}-${randomUUID().slice(0, 8)}`;
}

function traceBaseDir(ctx: ExtensionContext): string {
	return join(ctx.cwd, TRACE_DIR);
}

function runDir(ctx: ExtensionContext, runId: string): string {
	return join(traceBaseDir(ctx), runId);
}

function currentPath(ctx: ExtensionContext): string {
	return join(traceBaseDir(ctx), "current.json");
}

function manifestPathFor(ctx: ExtensionContext, runId: string): string {
	return join(runDir(ctx, runId), "manifest.json");
}

function stepsPathFor(ctx: ExtensionContext, runId: string): string {
	return join(runDir(ctx, runId), "steps.jsonl");
}

function reportPathFor(ctx: ExtensionContext, runId: string): string {
	return join(runDir(ctx, runId), "report.md");
}

function artifactAbsPath(ctx: ExtensionContext, runId: string, artifactPath: string): string {
	return join(runDir(ctx, runId), artifactPath);
}

function safeStringify(value: unknown): string {
	const seen = new WeakSet<object>();
	return JSON.stringify(
		value,
		(_key, val) => {
			if (typeof val === "bigint") return val.toString();
			if (typeof val === "function") return `[Function ${val.name || "anonymous"}]`;
			if (typeof val === "object" && val !== null) {
				if (seen.has(val)) return "[Circular]";
				seen.add(val);
			}
			return val;
		},
		2,
	);
}

function parseMaybeJson(value: unknown): any | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
	try {
		return JSON.parse(trimmed);
	} catch {
		return undefined;
	}
}

function getTextContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (block && typeof block === "object" && (block as any).type === "text") return String((block as any).text ?? "");
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function getMcpArgs(input: unknown): any | undefined {
	if (!input || typeof input !== "object") return undefined;
	const obj = input as JsonObject;
	if (typeof obj.args === "string") return parseMaybeJson(obj.args) ?? undefined;
	if (obj.args && typeof obj.args === "object") return obj.args;
	return undefined;
}

function operationFromToolEvent(toolName: string, input: unknown): string | undefined {
	if (toolName.startsWith("okn_")) return toolName;
	const embeddedOknTool = toolName.match(/(?:^|[.:/_-])(okn_[a-z0-9_]+)/i)?.[1];
	if (embeddedOknTool) return embeddedOknTool;

	if (toolName !== "mcp") return undefined;
	if (!input || typeof input !== "object") return undefined;

	const obj = input as JsonObject;
	const tool = typeof obj.tool === "string" ? obj.tool : undefined;
	const server = typeof obj.server === "string" ? obj.server : undefined;
	const connect = typeof obj.connect === "string" ? obj.connect : undefined;
	const describe = typeof obj.describe === "string" ? obj.describe : undefined;
	const search = typeof obj.search === "string" ? obj.search : undefined;
	const action = typeof obj.action === "string" ? obj.action : undefined;

	if (tool?.startsWith("okn_")) return tool;
	if (server === "okn") return tool ?? (action ? `okn_mcp_action:${action}` : "okn_mcp_server");
	if (connect === "okn") return "okn_mcp_connect";
	if (describe?.startsWith("okn_")) return `okn_mcp_describe:${describe}`;
	if (search && /\bokn\b|proto-okn|knowledge graph/i.test(search)) return "okn_mcp_search";

	return undefined;
}

function inferGraphInfo(toolName: string, operation: string, input: unknown): { graph?: string; graphs?: string[] } {
	const direct = input && typeof input === "object" ? (input as JsonObject) : undefined;
	const args = toolName === "mcp" ? getMcpArgs(input) : direct;
	if (!args || typeof args !== "object") return {};

	if (typeof args.graph_name === "string") return { graph: args.graph_name };
	if (typeof args.graph === "string") return { graph: args.graph };
	if (typeof args.graph_a === "string" && typeof args.graph_b === "string") return { graphs: [args.graph_a, args.graph_b] };

	if (operation === "okn_multi_graph_query" && args.queries && typeof args.queries === "object") {
		return { graphs: Object.keys(args.queries) };
	}

	if (Array.isArray(args.graphs)) {
		return { graphs: args.graphs.map(String) };
	}

	return {};
}

function extractResultPayload(content: unknown, details: unknown): any | undefined {
	if (details && typeof details === "object") return details;
	const text = getTextContent(content);
	return parseMaybeJson(text);
}

function summarizeResultPayload(payload: any, content: unknown): JsonObject {
	const summary: JsonObject = {};

	if (payload && typeof payload === "object") {
		if (typeof payload.count === "number") summary.row_count = payload.count;
		if (typeof payload.graph_count === "number") summary.graph_count = payload.graph_count;
		if (typeof payload.candidate_count === "number") summary.candidate_count = payload.candidate_count;
		if (Array.isArray(payload.columns)) summary.columns = payload.columns.map(String);
		if (Array.isArray(payload.data) && typeof summary.row_count !== "number") summary.row_count = payload.data.length;
		if (Array.isArray(payload.graphs)) {
			summary.graphs = payload.graphs.map((g: any) => (typeof g === "string" ? g : String(g?.name ?? g?.display_name ?? ""))).filter(Boolean);
		}
		if (payload.per_graph_counts && typeof payload.per_graph_counts === "object") {
			summary.per_graph_counts = payload.per_graph_counts;
		}
		if (payload.errors && typeof payload.errors === "object") {
			summary.errors = payload.errors;
		}
		if (typeof payload.can_join === "boolean") summary.can_join = payload.can_join;
		if (Array.isArray(payload.common_identifiers)) summary.common_identifiers = payload.common_identifiers;
	}

	const text = getTextContent(content);
	if (text) summary.content_chars = text.length;

	return summary;
}

function escapeMarkdown(value: string): string {
	return value.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function mermaidLabel(value: string): string {
	return value.replace(/["<>]/g, "'").slice(0, 90);
}

function extractQueriesFromInputArtifact(inputArtifact: any, toolName: string, operation: string): Array<{ graph?: string; query: string }> {
	const input = inputArtifact?.input ?? inputArtifact;
	const args = toolName === "mcp" ? getMcpArgs(input) : input;
	if (!args || typeof args !== "object") return [];

	if (typeof args.query_string === "string") {
		return [{ graph: typeof args.graph_name === "string" ? args.graph_name : undefined, query: args.query_string }];
	}

	if (operation === "okn_multi_graph_query" && args.queries && typeof args.queries === "object") {
		return Object.entries(args.queries)
			.filter(([_graph, query]) => typeof query === "string")
			.map(([graph, query]) => ({ graph, query: query as string }));
	}

	return [];
}

async function readJsonFile<T = any>(path: string): Promise<T | undefined> {
	try {
		const text = await readFile(path, "utf8");
		return JSON.parse(text) as T;
	} catch {
		return undefined;
	}
}

async function writeJsonFile(path: string, value: unknown): Promise<ArtifactRef> {
	const text = `${safeStringify(value)}\n`;
	await writeFile(path, text, "utf8");
	return {
		path: basename(path),
		sha256: sha256(text),
		bytes: Buffer.byteLength(text, "utf8"),
	};
}

async function writeArtifact(ctx: ExtensionContext, runId: string, artifactPath: string, value: unknown): Promise<ArtifactRef> {
	const abs = artifactAbsPath(ctx, runId, artifactPath);
	await mkdir(join(runDir(ctx, runId), "artifacts"), { recursive: true });
	const ref = await writeJsonFile(abs, value);
	return { ...ref, path: artifactPath };
}

async function appendStepEvent(ctx: ExtensionContext, runId: string, event: unknown): Promise<void> {
	const path = stepsPathFor(ctx, runId);
	const existing = await readFile(path, "utf8").catch(() => "");
	await writeFile(path, `${existing}${safeStringify(event)}\n`, "utf8");
}

async function saveManifest(ctx: ExtensionContext, manifest: TraceManifest): Promise<void> {
	manifest.updated_at = nowIso();
	await mkdir(runDir(ctx, manifest.run_id), { recursive: true });
	await writeFile(manifestPathFor(ctx, manifest.run_id), `${safeStringify(manifest)}\n`, "utf8");
}

function updateStatus(ctx: ExtensionContext, state: TraceState): void {
	if (!state.activeRunId || !state.manifest) {
		ctx.ui.setStatus("okn-trace", undefined);
		return;
	}
	const count = state.manifest.steps.length;
	ctx.ui.setStatus("okn-trace", `OKN trace ${state.activeRunId} · ${count} step${count === 1 ? "" : "s"}`);
}

async function loadCurrentState(ctx: ExtensionContext, state: TraceState): Promise<void> {
	state.baseDir = traceBaseDir(ctx);
	state.pending.clear();
	state.manifest = undefined;
	state.activeRunId = undefined;
	state.lastRunId = undefined;
	state.stepSeq = 0;

	const current = await readJsonFile<{ activeRunId?: string; lastRunId?: string }>(currentPath(ctx));
	state.activeRunId = current?.activeRunId;
	state.lastRunId = current?.lastRunId ?? current?.activeRunId;

	if (state.activeRunId) {
		const manifest = await readJsonFile<TraceManifest>(manifestPathFor(ctx, state.activeRunId));
		if (manifest && manifest.status === "active") {
			state.manifest = manifest;
			state.stepSeq = manifest.steps.length;
		} else {
			state.activeRunId = undefined;
		}
	}
}

async function writeCurrentState(ctx: ExtensionContext, state: TraceState): Promise<void> {
	await mkdir(traceBaseDir(ctx), { recursive: true });
	await writeFile(
		currentPath(ctx),
		`${safeStringify({ activeRunId: state.activeRunId, lastRunId: state.lastRunId, updated_at: nowIso() })}\n`,
		"utf8",
	);
}

async function startTrace(ctx: ExtensionContext, state: TraceState, question?: string, auto = false): Promise<TraceManifest> {
	await mkdir(traceBaseDir(ctx), { recursive: true });

	const runId = createRunId();
	const manifest: TraceManifest = {
		version: "0.1",
		run_id: runId,
		question: question?.trim() || (auto ? "Auto-started after detecting OKN tool usage." : undefined),
		created_at: nowIso(),
		updated_at: nowIso(),
		status: "active",
		mode: "passive",
		cwd: ctx.cwd,
		steps: [],
	};

	await mkdir(join(runDir(ctx, runId), "artifacts"), { recursive: true });
	await writeFile(stepsPathFor(ctx, runId), "", "utf8");
	await saveManifest(ctx, manifest);

	state.activeRunId = runId;
	state.lastRunId = runId;
	state.manifest = manifest;
	state.stepSeq = 0;
	state.pending.clear();
	await writeCurrentState(ctx, state);
	updateStatus(ctx, state);

	return manifest;
}

async function stopTrace(ctx: ExtensionContext, state: TraceState): Promise<TraceManifest | undefined> {
	const manifest = state.manifest;
	if (!manifest) return undefined;

	manifest.status = "stopped";
	await saveManifest(ctx, manifest);
	state.lastRunId = manifest.run_id;
	state.activeRunId = undefined;
	state.manifest = undefined;
	state.pending.clear();
	await writeCurrentState(ctx, state);
	updateStatus(ctx, state);
	return manifest;
}

async function generateReport(ctx: ExtensionContext, runId: string): Promise<string> {
	const manifest = await readJsonFile<TraceManifest>(manifestPathFor(ctx, runId));
	if (!manifest) throw new Error(`Trace manifest not found for ${runId}`);

	const lines: string[] = [];
	lines.push(`# OKN Trace Report`);
	lines.push("");
	lines.push(`Run ID: \`${manifest.run_id}\``);
	lines.push(`Status: \`${manifest.status}\``);
	lines.push(`Mode: \`${manifest.mode}\``);
	lines.push(`Created: ${manifest.created_at}`);
	lines.push(`Updated: ${manifest.updated_at}`);
	lines.push(`Working directory: \`${manifest.cwd}\``);
	lines.push("");
	if (manifest.question) {
		lines.push(`## Question`);
		lines.push("");
		lines.push(`> ${manifest.question}`);
		lines.push("");
	}

	lines.push(`## Summary`);
	lines.push("");
	lines.push(`Total captured OKN steps: **${manifest.steps.length}**`);
	const graphs = new Set<string>();
	for (const step of manifest.steps) {
		if (step.graph) graphs.add(step.graph);
		for (const graph of step.graphs ?? []) graphs.add(graph);
	}
	if (graphs.size > 0) lines.push(`Graphs mentioned: ${Array.from(graphs).map((g) => `\`${g}\``).join(", ")}`);
	lines.push("");

	lines.push(`## Step table`);
	lines.push("");
	lines.push(`| # | Step | Operation | Graph(s) | Status | Rows | Columns | Artifacts |`);
	lines.push(`|---:|---|---|---|---|---:|---|---|`);
	manifest.steps.forEach((step, index) => {
		const graphText = step.graph ?? (step.graphs?.join(", ") ?? "");
		const rows = typeof step.row_count === "number" ? String(step.row_count) : "";
		const columns = step.columns?.slice(0, 8).join(", ") ?? "";
		const refs = [step.input_ref, step.output_ref].filter(Boolean).map((r) => `\`${r}\``).join("<br>");
		lines.push(
			`| ${index + 1} | \`${step.id}\` | \`${escapeMarkdown(step.operation)}\` | ${escapeMarkdown(graphText)} | ${step.status} | ${rows} | ${escapeMarkdown(columns)} | ${refs} |`,
		);
	});
	lines.push("");

	lines.push(`## Flow`);
	lines.push("");
	lines.push("```mermaid");
	lines.push("flowchart TD");
	lines.push(`  q["Question / trace start"]`);
	let previousNode = "q";
	manifest.steps.forEach((step, index) => {
		const node = `s${index + 1}`;
		const label = mermaidLabel(`${index + 1}. ${step.operation}${step.graph ? ` (${step.graph})` : ""}`);
		lines.push(`  ${node}["${label}"]`);
		lines.push(`  ${previousNode} --> ${node}`);
		previousNode = node;
	});
	lines.push("```");
	lines.push("");

	lines.push(`## Detailed steps`);
	lines.push("");
	for (const [index, step] of manifest.steps.entries()) {
		lines.push(`### ${index + 1}. ${step.id}`);
		lines.push("");
		lines.push(`- Operation: \`${step.operation}\``);
		lines.push(`- Tool: \`${step.tool_name}\``);
		lines.push(`- Tool call ID: \`${step.tool_call_id}\``);
		if (step.graph) lines.push(`- Graph: \`${step.graph}\``);
		if (step.graphs?.length) lines.push(`- Graphs: ${step.graphs.map((g) => `\`${g}\``).join(", ")}`);
		lines.push(`- Status: \`${step.status}\``);
		lines.push(`- Started: ${step.started_at}`);
		if (step.ended_at) lines.push(`- Ended: ${step.ended_at}`);
		if (typeof step.row_count === "number") lines.push(`- Row count: ${step.row_count}`);
		if (step.columns?.length) lines.push(`- Columns: ${step.columns.map((c) => `\`${c}\``).join(", ")}`);
		if (step.input_ref) lines.push(`- Input artifact: \`${step.input_ref}\` (${step.input_bytes ?? "?"} bytes, sha256 \`${step.input_sha256}\`)`);
		if (step.output_ref) lines.push(`- Output artifact: \`${step.output_ref}\` (${step.output_bytes ?? "?"} bytes, sha256 \`${step.output_sha256}\`)`);
		if (step.error) lines.push(`- Error: ${step.error}`);

		if (step.input_ref) {
			const inputArtifact = await readJsonFile(artifactAbsPath(ctx, runId, step.input_ref));
			const queries = extractQueriesFromInputArtifact(inputArtifact, step.tool_name, step.operation);
			if (queries.length) {
				lines.push("");
				lines.push(`#### Captured query text`);
				for (const query of queries) {
					if (query.graph) lines.push("");
					if (query.graph) lines.push(`Graph: \`${query.graph}\``);
					lines.push("");
					lines.push("```sparql");
					lines.push(query.query.trim());
					lines.push("```");
				}
			}
		}

		if (step.result_summary && Object.keys(step.result_summary).length) {
			lines.push("");
			lines.push(`#### Result summary`);
			lines.push("");
			lines.push("```json");
			lines.push(safeStringify(step.result_summary));
			lines.push("```");
		}
		lines.push("");
	}

	lines.push(`## Re-run notes`);
	lines.push("");
	lines.push(`Phase 1 is passive capture only. Re-running from this manifest will be implemented in a later milestone.`);
	lines.push(`For now, use the input artifacts and captured SPARQL blocks above as the reproducibility source of truth.`);
	lines.push("");

	const report = `${lines.join("\n")}\n`;
	await writeFile(reportPathFor(ctx, runId), report, "utf8");
	return reportPathFor(ctx, runId);
}

async function listRuns(ctx: ExtensionContext): Promise<Array<{ runId: string; mtimeMs: number; status?: string; question?: string }>> {
	await mkdir(traceBaseDir(ctx), { recursive: true });
	const entries = await readdir(traceBaseDir(ctx), { withFileTypes: true }).catch(() => []);
	const runs: Array<{ runId: string; mtimeMs: number; status?: string; question?: string }> = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const runId = entry.name;
		const manifest = await readJsonFile<TraceManifest>(manifestPathFor(ctx, runId));
		const info = await stat(manifestPathFor(ctx, runId)).catch(() => undefined);
		runs.push({ runId, mtimeMs: info?.mtimeMs ?? 0, status: manifest?.status, question: manifest?.question });
	}
	return runs.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function enqueue(state: TraceState, task: () => Promise<void>): Promise<void> {
	state.writeQueue = state.writeQueue.then(task, task);
	return state.writeQueue;
}

async function recordToolCall(ctx: ExtensionContext, state: TraceState, event: any, operation: string): Promise<void> {
	if (!state.manifest || !state.activeRunId) {
		await startTrace(ctx, state, undefined, true);
	}
	if (!state.manifest || !state.activeRunId) return;

	const runId = state.activeRunId;
	const seq = ++state.stepSeq;
	const stepId = `${String(seq).padStart(3, "0")}-${sanitizeSegment(operation)}`;
	const startedAt = nowIso();
	const graphInfo = inferGraphInfo(event.toolName, operation, event.input);

	const inputArtifactPath = join("artifacts", `${stepId}-input.json`);
	const inputRef = await writeArtifact(ctx, runId, inputArtifactPath, {
		event: "tool_call",
		tool_call_id: event.toolCallId,
		tool_name: event.toolName,
		operation,
		input: event.input,
		captured_at: startedAt,
	});

	const step: TraceStep = {
		id: stepId,
		tool_call_id: event.toolCallId,
		tool_name: event.toolName,
		operation,
		status: "running",
		started_at: startedAt,
		input_ref: inputRef.path,
		input_sha256: inputRef.sha256,
		input_bytes: inputRef.bytes,
		...graphInfo,
	};

	state.pending.set(event.toolCallId, { stepId, operation, startedAt });
	state.manifest.steps.push(step);
	await appendStepEvent(ctx, runId, { event: "tool_call", step, captured_at: startedAt });
	await saveManifest(ctx, state.manifest);
	updateStatus(ctx, state);
}

async function recordToolResult(ctx: ExtensionContext, state: TraceState, event: any): Promise<void> {
	if (!state.manifest || !state.activeRunId) return;
	const pending = state.pending.get(event.toolCallId);
	if (!pending) return;

	const runId = state.activeRunId;
	const endedAt = nowIso();
	const step = state.manifest.steps.find((candidate) => candidate.id === pending.stepId);
	if (!step) return;

	const payload = extractResultPayload(event.content, event.details);
	const resultSummary = summarizeResultPayload(payload, event.content);
	const outputArtifactPath = join("artifacts", `${pending.stepId}-result.json`);
	const outputRef = await writeArtifact(ctx, runId, outputArtifactPath, {
		event: "tool_result",
		tool_call_id: event.toolCallId,
		tool_name: event.toolName,
		operation: pending.operation,
		is_error: Boolean(event.isError),
		content: event.content,
		details: event.details,
		parsed_payload: payload,
		captured_at: endedAt,
	});

	step.status = event.isError ? "error" : "ok";
	step.ended_at = endedAt;
	step.output_ref = outputRef.path;
	step.output_sha256 = outputRef.sha256;
	step.output_bytes = outputRef.bytes;
	step.result_summary = resultSummary;
	if (typeof resultSummary.row_count === "number") step.row_count = resultSummary.row_count;
	if (Array.isArray(resultSummary.columns)) step.columns = resultSummary.columns.map(String);
	if (Array.isArray(resultSummary.graphs) && !step.graphs?.length) step.graphs = resultSummary.graphs.map(String);
	if (event.isError) step.error = getTextContent(event.content).slice(0, 1000) || "Tool result marked as error.";

	state.pending.delete(event.toolCallId);
	await appendStepEvent(ctx, runId, { event: "tool_result", step, captured_at: endedAt });
	await saveManifest(ctx, state.manifest);
	updateStatus(ctx, state);
}

function helpText(): string {
	return [
		"OKN trace commands:",
		"  /okn-trace start [question]   Start a passive trace run",
		"  /okn-trace status             Show current trace status",
		"  /okn-trace stop               Stop current run and generate report",
		"  /okn-trace report [run-id]    Generate/show report for current or named run",
		"  /okn-trace list               List trace runs",
		"  /okn-trace help               Show this help",
	].join("\n");
}

export default function (pi: ExtensionAPI) {
	const state: TraceState = {
		stepSeq: 0,
		pending: new Map(),
		writeQueue: Promise.resolve(),
	};

	pi.registerMessageRenderer(TRACE_CUSTOM_TYPE, (message, { expanded }, theme) => {
		const details = message.details as JsonObject | undefined;
		let text = theme.fg("accent", theme.bold("OKN Trace"));
		text += ` ${String(message.content ?? "")}`;
		if (expanded && details) {
			text += `\n${theme.fg("dim", safeStringify(details))}`;
		}
		const box = new Box(1, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(text, 0, 0));
		return box;
	});

	pi.on("session_start", async (_event, ctx) => {
		await loadCurrentState(ctx, state);
		updateStatus(ctx, state);
	});

	pi.on("tool_call", async (event, ctx) => {
		const operation = operationFromToolEvent(event.toolName, event.input);
		if (!operation) return;

		try {
			await enqueue(state, async () => recordToolCall(ctx, state, event, operation));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`OKN trace failed to record tool call: ${message}`, "warning");
		}
	});

	pi.on("tool_result", async (event, ctx) => {
		try {
			await enqueue(state, async () => recordToolResult(ctx, state, event));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`OKN trace failed to record tool result: ${message}`, "warning");
		}
	});

	pi.registerCommand("okn-trace", {
		description: "Manage passive Proto-OKN trace recording",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const [commandRaw, ...rest] = trimmed.split(/\s+/).filter(Boolean);
			const command = commandRaw ?? "status";
			const remainder = rest.join(" ");

			if (command === "help" || command === "--help" || command === "-h") {
				ctx.ui.notify(helpText(), "info");
				return;
			}

			if (command === "start") {
				if (state.manifest && state.activeRunId) {
					ctx.ui.notify(`OKN trace already active: ${state.activeRunId}`, "warning");
					return;
				}
				const manifest = await startTrace(ctx, state, remainder || undefined, false);
				pi.appendEntry(TRACE_CUSTOM_TYPE, { event: "start", runId: manifest.run_id, question: manifest.question });
				ctx.ui.notify(`Started OKN trace ${manifest.run_id}`, "info");
				pi.sendMessage({
					customType: TRACE_CUSTOM_TYPE,
					content: `started ${manifest.run_id}`,
					display: true,
					details: { runId: manifest.run_id, path: runDir(ctx, manifest.run_id), question: manifest.question },
				});
				return;
			}

			if (command === "stop") {
				const manifest = await stopTrace(ctx, state);
				if (!manifest) {
					ctx.ui.notify("No active OKN trace.", "info");
					return;
				}
				const reportPath = await generateReport(ctx, manifest.run_id);
				pi.appendEntry(TRACE_CUSTOM_TYPE, { event: "stop", runId: manifest.run_id, reportPath });
				ctx.ui.notify(`Stopped OKN trace ${manifest.run_id}; report: ${reportPath}`, "info");
				pi.sendMessage({
					customType: TRACE_CUSTOM_TYPE,
					content: `stopped ${manifest.run_id}`,
					display: true,
					details: { runId: manifest.run_id, reportPath, steps: manifest.steps.length },
				});
				return;
			}

			if (command === "report") {
				const runId = remainder || state.activeRunId || state.lastRunId;
				if (!runId) {
					ctx.ui.notify("No current or previous OKN trace run found.", "warning");
					return;
				}
				const reportPath = await generateReport(ctx, runId);
				ctx.ui.notify(`OKN trace report: ${reportPath}`, "info");
				pi.sendMessage({
					customType: TRACE_CUSTOM_TYPE,
					content: `report ${runId}`,
					display: true,
					details: { runId, reportPath },
				});
				return;
			}

			if (command === "list") {
				const runs = await listRuns(ctx);
				if (runs.length === 0) {
					ctx.ui.notify("No OKN trace runs found.", "info");
					return;
				}
				const text = runs
					.slice(0, 20)
					.map((run) => `${run.runId} [${run.status ?? "unknown"}]${run.question ? ` — ${run.question}` : ""}`)
					.join("\n");
				ctx.ui.notify(`OKN trace runs:\n${text}`, "info");
				return;
			}

			if (command === "status" || command === "") {
				if (!state.manifest || !state.activeRunId) {
					ctx.ui.notify(
						state.lastRunId
							? `No active OKN trace. Last run: ${state.lastRunId}`
							: "No active OKN trace. Use /okn-trace start [question] to begin.",
						"info",
					);
					return;
				}
				ctx.ui.notify(
					`Active OKN trace: ${state.activeRunId}\nSteps: ${state.manifest.steps.length}\nPath: ${runDir(ctx, state.activeRunId)}`,
					"info",
				);
				return;
			}

			ctx.ui.notify(`Unknown /okn-trace command: ${command}\n\n${helpText()}`, "warning");
		},
	});
}
