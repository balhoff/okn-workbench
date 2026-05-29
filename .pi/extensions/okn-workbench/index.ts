import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const REGISTRY_URL =
	"https://raw.githubusercontent.com/frink-okn/okn-registry/refs/heads/main/docs/registry/kgs.yaml";
const FEDERATION_ENDPOINT = "https://frink.apps.renci.org/federation/sparql";
const DEFAULT_VOID_ENDPOINT = "https://apps.okn.us/okn-void/sparql";
const WORKBENCH_DIR = join(".pi", "okn-workbench");
const execFileAsync = promisify(execFile);

type Json = Record<string, any>;

interface RegistryGraph {
	shortname: string;
	title?: string;
	description?: string;
	sparql?: string;
	tpf?: string;
	stats?: string;
	homepage?: string;
	funding?: string;
	named_graph_uri: string;
	included_in_federation: boolean;
	included_in_federation_source: "registry" | "default_assumed";
	aliases: string[];
}

interface ArtifactSummary {
	id: string;
	type: string;
	path: string;
	sha256: string;
	bytes: number;
	created_at: string;
	graph_name?: string;
	endpoint_url?: string;
	query_hash?: string;
	row_count?: number;
	columns?: string[];
}

interface WorkbenchManifest {
	version: "0.1";
	run_id: string;
	question?: string;
	created_at: string;
	updated_at: string;
	registry_url: string;
	federation_endpoint: string;
	artifacts: ArtifactSummary[];
}

interface WorkbenchState {
	currentRunId?: string;
	manifest?: WorkbenchManifest;
	registryCache?: { fetchedAt: number; graphs: RegistryGraph[]; raw: string };
	writeQueue: Promise<void>;
}

const LOCAL_ALIASES: Record<string, string[]> = {
	"biobricks-toxcast": ["toxcast", "epa toxcast", "invitrodb", "toxcast invitrodb"],
	"biobricks-tox21": ["tox21"],
	"biobricks-ice": ["ice", "epa ice", "niceatm ice"],
	"biobricks-aopwiki": ["aopwiki", "aop-wiki", "adverse outcome pathways"],
	"biobricks-mesh": ["mesh", "medical subject headings"],
	"sawgraph": ["sawgraph", "safe agricultural products and water graph", "pfas kg"],
	"spoke-okn": ["spoke", "spoke okn"],
	"spoke-genelab": ["genelab", "spoke genelab", "space biology"],
	"gene-expression-atlas-okn": ["gene expression atlas", "gea", "expression atlas"],
	"okn-void": ["void", "okn void", "schema stats", "void graph"],
	"spatialkg": ["spatial kg", "s2", "administrative boundaries"],
	"fiokg": ["fio", "facility registry", "frs", "facilities and industries"],
};

function nowIso(): string {
	return new Date().toISOString();
}

function stamp(): string {
	return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function sha256(textOrBytes: string | Uint8Array): string {
	return createHash("sha256").update(textOrBytes).digest("hex");
}

function sanitize(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9_.-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 96) || "artifact";
}

function stripYamlScalar(value: string): string | undefined {
	let v = value.trim();
	if (!v || v === "null" || v === "~") return undefined;
	if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
		v = v.slice(1, -1);
	}
	return v.replace(/\\"/g, '"');
}

function parseYamlBoolean(value: string): boolean | undefined {
	const v = stripYamlScalar(value)?.toLowerCase();
	if (v === "true" || v === "yes") return true;
	if (v === "false" || v === "no") return false;
	return undefined;
}

function parseRegistryYaml(text: string): RegistryGraph[] {
	const graphs: RegistryGraph[] = [];
	let current: Partial<RegistryGraph> | undefined;
	let continuationKey: "description" | undefined;

	const push = () => {
		if (!current?.shortname) return;
		const shortname = current.shortname;
		const registryFederationMembership = current.included_in_federation;
		graphs.push({
			shortname,
			title: current.title,
			description: current.description?.replace(/\s+/g, " ").trim(),
			sparql: current.sparql,
			tpf: current.tpf,
			stats: current.stats,
			homepage: current.homepage,
			funding: current.funding,
			named_graph_uri: current.named_graph_uri ?? `https://purl.org/okn/frink/kg/${shortname}`,
			// kgs.yaml does not currently publish federation membership. Assume registered KGs
			// are queryable through the unified endpoint unless a future registry field says otherwise.
			included_in_federation: registryFederationMembership ?? true,
			included_in_federation_source: registryFederationMembership === undefined ? "default_assumed" : "registry",
			aliases: LOCAL_ALIASES[shortname] ?? [],
		});
	};

	for (const line of text.split(/\r?\n/)) {
		if (/^-\s/.test(line)) {
			push();
			current = {};
			continuationKey = undefined;
			const rest = line.replace(/^-\s+/, "");
			const m = rest.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
			if (m && m[1] === "shortname") current.shortname = stripYamlScalar(m[2]) ?? "";
			continue;
		}

		if (!current) continue;

		const top = line.match(/^  ([A-Za-z0-9_-]+):\s*(.*)$/);
		if (top) {
			const key = top[1];
			const value = stripYamlScalar(top[2]);
			continuationKey = undefined;
			if (key === "shortname") current.shortname = value ?? "";
			else if (key === "title") current.title = value;
			else if (key === "description") {
				current.description = value ?? "";
				continuationKey = "description";
			} else if (key === "sparql") current.sparql = value;
			else if (key === "tpf") current.tpf = value;
			else if (key === "stats") current.stats = value;
			else if (key === "homepage") current.homepage = value;
			else if (key === "funding") current.funding = value;
			else if (key === "included_in_federation" || key === "included-in-federation") current.included_in_federation = parseYamlBoolean(top[2]);
			continue;
		}

		if (continuationKey && /^    \S/.test(line) && !/^    [A-Za-z0-9_-]+:\s/.test(line)) {
			current[continuationKey] = `${current[continuationKey] ?? ""} ${line.trim()}`;
		}
	}
	push();
	return graphs;
}

async function fetchTextResponse(
	url: string,
	timeoutMs: number,
	accept = "text/plain,*/*",
): Promise<{ text: string; contentType?: string }> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(url, { signal: controller.signal, headers: { Accept: accept } });
		const text = await response.text();
		if (!response.ok) throw new Error(`${response.status} ${response.statusText}: ${text.slice(0, 2000)}`);
		return { text, contentType: response.headers.get("content-type") ?? undefined };
	} finally {
		clearTimeout(timeout);
	}
}

async function fetchText(url: string, timeoutMs: number, accept = "text/plain,*/*"): Promise<string> {
	return (await fetchTextResponse(url, timeoutMs, accept)).text;
}

async function loadRegistry(state: WorkbenchState, timeoutMs = 30_000): Promise<{ graphs: RegistryGraph[]; raw: string }> {
	const cached = state.registryCache;
	if (cached && Date.now() - cached.fetchedAt < 10 * 60_000) {
		return { graphs: cached.graphs, raw: cached.raw };
	}
	const raw = await fetchText(REGISTRY_URL, timeoutMs);
	const graphs = parseRegistryYaml(raw);
	state.registryCache = { fetchedAt: Date.now(), graphs, raw };
	return { graphs, raw };
}

function graphSearchScore(graph: RegistryGraph, query: string): number {
	const q = query.toLowerCase().trim();
	if (!q) return 1;
	const terms = q.split(/\s+/).filter(Boolean);
	const title = graph.title?.toLowerCase() ?? "";
	const shortname = graph.shortname.toLowerCase();
	const description = graph.description?.toLowerCase() ?? "";
	const aliases = graph.aliases.map((a) => a.toLowerCase());
	let score = 0;
	if (shortname === q) score += 100;
	if (title === q) score += 80;
	if (aliases.includes(q)) score += 90;
	if (shortname.includes(q)) score += 30;
	if (title.includes(q)) score += 25;
	if (aliases.some((a) => a.includes(q))) score += 35;
	for (const term of terms) {
		if (shortname.includes(term)) score += 8;
		if (title.includes(term)) score += 5;
		if (aliases.some((a) => a.includes(term))) score += 10;
		if (description.includes(term)) score += 2;
	}
	return score;
}

function resolveGraph(graphs: RegistryGraph[], name: string): RegistryGraph | undefined {
	const q = name.toLowerCase();
	return graphs.find(
		(g) =>
			g.shortname.toLowerCase() === q ||
			g.title?.toLowerCase() === q ||
			g.aliases.some((alias) => alias.toLowerCase() === q),
	);
}

function workbenchBase(ctx: ExtensionContext): string {
	return join(ctx.cwd, WORKBENCH_DIR);
}

function runDir(ctx: ExtensionContext, runId: string): string {
	return join(workbenchBase(ctx), "runs", runId);
}

function currentPath(ctx: ExtensionContext): string {
	return join(workbenchBase(ctx), "current.json");
}

function manifestPath(ctx: ExtensionContext, runId: string): string {
	return join(runDir(ctx, runId), "manifest.json");
}

async function readJson<T>(path: string): Promise<T | undefined> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as T;
	} catch {
		return undefined;
	}
}

async function saveManifest(ctx: ExtensionContext, state: WorkbenchState): Promise<void> {
	if (!state.manifest) return;
	state.manifest.updated_at = nowIso();
	await mkdir(runDir(ctx, state.manifest.run_id), { recursive: true });
	await writeFile(manifestPath(ctx, state.manifest.run_id), `${JSON.stringify(state.manifest, null, 2)}\n`, "utf8");
	await mkdir(workbenchBase(ctx), { recursive: true });
	await writeFile(currentPath(ctx), `${JSON.stringify({ currentRunId: state.currentRunId }, null, 2)}\n`, "utf8");
}

async function loadState(ctx: ExtensionContext, state: WorkbenchState): Promise<void> {
	const current = await readJson<{ currentRunId?: string }>(currentPath(ctx));
	state.currentRunId = current?.currentRunId;
	state.manifest = undefined;
	if (state.currentRunId) {
		state.manifest = await readJson<WorkbenchManifest>(manifestPath(ctx, state.currentRunId));
	}
}

async function ensureRun(ctx: ExtensionContext, state: WorkbenchState, question?: string): Promise<WorkbenchManifest> {
	if (state.manifest && state.currentRunId) return state.manifest;
	const runId = `okn-direct-${stamp()}-${randomUUID().slice(0, 8)}`;
	state.currentRunId = runId;
	state.manifest = {
		version: "0.1",
		run_id: runId,
		question,
		created_at: nowIso(),
		updated_at: nowIso(),
		registry_url: REGISTRY_URL,
		federation_endpoint: FEDERATION_ENDPOINT,
		artifacts: [],
	};
	await saveManifest(ctx, state);
	return state.manifest;
}

async function appendArtifact(
	ctx: ExtensionContext,
	state: WorkbenchState,
	type: string,
	nameHint: string,
	payload: unknown,
	metadata: Partial<ArtifactSummary> = {},
): Promise<ArtifactSummary> {
	const manifest = await ensureRun(ctx, state);
	const id = `${String(manifest.artifacts.length + 1).padStart(3, "0")}-${sanitize(nameHint)}`;
	const relPath = join("artifacts", `${id}.json`);
	const absPath = join(runDir(ctx, manifest.run_id), relPath);
	await mkdir(join(runDir(ctx, manifest.run_id), "artifacts"), { recursive: true });
	const text = `${JSON.stringify(payload, null, 2)}\n`;
	await writeFile(absPath, text, "utf8");
	const summary: ArtifactSummary = {
		id,
		type,
		path: relPath,
		sha256: sha256(text),
		bytes: Buffer.byteLength(text, "utf8"),
		created_at: nowIso(),
		...metadata,
	};
	manifest.artifacts.push(summary);
	await saveManifest(ctx, state);
	return summary;
}

function enqueue<T>(state: WorkbenchState, task: () => Promise<T>): Promise<T> {
	const run = state.writeQueue.then(task, task);
	state.writeQueue = run.then(() => undefined, () => undefined);
	return run;
}

async function loadManifestForRun(ctx: ExtensionContext, state: WorkbenchState, runId?: string): Promise<WorkbenchManifest> {
	if (runId) {
		const manifest = await readJson<WorkbenchManifest>(manifestPath(ctx, runId));
		if (!manifest) throw new Error(`Unknown OKN workbench run or missing manifest: ${runId}`);
		return manifest;
	}
	await loadState(ctx, state);
	if (!state.currentRunId || !state.manifest) {
		throw new Error("No current OKN workbench run. Use /okn-workbench start [question] first, or provide run_id.");
	}
	return state.manifest;
}

function artifactFileNameWithoutExt(artifact: ArtifactSummary): string {
	const file = basename(artifact.path);
	return file.endsWith(".json") ? file.slice(0, -5) : file;
}

function compactArtifactSummary(artifact: ArtifactSummary): ArtifactSummary {
	return {
		id: artifact.id,
		type: artifact.type,
		path: artifact.path,
		sha256: artifact.sha256,
		bytes: artifact.bytes,
		created_at: artifact.created_at,
		...(artifact.graph_name ? { graph_name: artifact.graph_name } : {}),
		...(artifact.endpoint_url ? { endpoint_url: artifact.endpoint_url } : {}),
		...(artifact.query_hash ? { query_hash: artifact.query_hash } : {}),
		...(artifact.row_count !== undefined ? { row_count: artifact.row_count } : {}),
		...(artifact.columns ? { columns: artifact.columns } : {}),
	};
}

function resolveArtifact(manifest: WorkbenchManifest, selector: { artifact_id?: string; path?: string }): ArtifactSummary {
	const value = (selector.artifact_id ?? selector.path ?? "").trim();
	if (!value) throw new Error("Provide artifact_id or path.");
	const normalized = value.replace(/^\.\//, "");
	const exact = manifest.artifacts.filter(
		(artifact) =>
			artifact.id === normalized ||
			artifact.path === normalized ||
			basename(artifact.path) === normalized ||
			artifactFileNameWithoutExt(artifact) === normalized,
	);
	if (exact.length === 1) return exact[0];
	if (exact.length > 1) throw new Error(`Artifact selector matched multiple artifacts: ${exact.map((a) => a.id).join(", ")}`);
	const prefix = manifest.artifacts.filter(
		(artifact) =>
			artifact.id.startsWith(normalized) ||
			artifact.path.endsWith(normalized) ||
			artifactFileNameWithoutExt(artifact).startsWith(normalized),
	);
	if (prefix.length === 1) return prefix[0];
	if (prefix.length > 1) throw new Error(`Artifact selector is ambiguous: ${prefix.map((a) => a.id).join(", ")}`);
	throw new Error(`Artifact not found in run ${manifest.run_id}: ${value}`);
}

function pickColumns(row: unknown, columns?: string[]): unknown {
	if (!columns?.length || !row || typeof row !== "object" || Array.isArray(row)) return row;
	const picked: Json = {};
	for (const column of columns) picked[column] = (row as Json)[column] ?? null;
	return picked;
}

function previewArray(rows: unknown, maxRows: number, columns?: string[]): { row_count: number; returned_rows: number; rows: unknown[] } | undefined {
	if (!Array.isArray(rows)) return undefined;
	const limit = Math.max(0, Math.min(maxRows, 100));
	return {
		row_count: rows.length,
		returned_rows: Math.min(rows.length, limit),
		rows: rows.slice(0, limit).map((row) => pickColumns(row, columns)),
	};
}

function topLevelKeys(value: unknown): string[] {
	return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value as Json).sort() : [];
}

function previewArtifactPayload(artifact: ArtifactSummary, payload: Json, maxRows: number, columns?: string[], includeQuery = false): Json {
	const common = { artifact: compactArtifactSummary(artifact), top_level_keys: topLevelKeys(payload) };
	if (artifact.type === "sparql_result") {
		return {
			...common,
			graph_name: payload.graph_name ?? artifact.graph_name,
			endpoint_url: payload.endpoint_url ?? artifact.endpoint_url,
			access_mode: payload.access_mode,
			query_hash: payload.query_hash ?? artifact.query_hash,
			columns: payload.columns ?? artifact.columns,
			row_count: payload.row_count ?? artifact.row_count,
			preview: previewArray(payload.rows, maxRows, columns),
			...(includeQuery
				? {
						query_original: payload.query_original,
						query_final: payload.query_final,
					}
				: {}),
		};
	}
	if (artifact.type === "tpf_cardinality") {
		return {
			...common,
			graph_name: payload.graph_name ?? artifact.graph_name,
			tpf_url: payload.tpf_url,
			pattern: payload.pattern,
			effective_pattern: payload.effective_pattern,
			cardinality: payload.cardinality ?? payload.totalItems ?? payload.triples,
			totalItems: payload.totalItems,
			triples: payload.triples,
			itemsPerPage: payload.itemsPerPage,
			size_class: payload.size_class,
			planning_advice: payload.planning_advice,
			content_type: payload.content_type,
			warnings: payload.warnings ?? [],
		};
	}
	if (artifact.type === "void_schema") {
		return {
			...common,
			graph_name: payload.graph_name,
			dataset_uri: payload.dataset_uri,
			void_endpoint: payload.void_endpoint,
			dataset: payload.dataset,
			summary: payload.summary,
			query_hashes: Object.fromEntries(Object.entries(payload.queries ?? {}).map(([key, value]) => [key, (value as Json).query_hash])),
			preview: previewArray(payload.classes, maxRows, columns),
		};
	}
	if (artifact.type === "term_labels") {
		return {
			...common,
			graph_name: payload.graph_name,
			endpoint_url: payload.endpoint_url,
			query_hash: payload.query_hash,
			summary: payload.summary,
			preview: previewArray(payload.terms, maxRows, columns),
			...(includeQuery ? { query: payload.query, query_final: payload.query_final } : {}),
		};
	}
	if (artifact.type === "local_join_result" || artifact.type === "duckdb_result") {
		const primaryKey = ["joined", "rows", "results"].find((key) => Array.isArray(payload[key]));
		const arrayPreviews: Json = {};
		for (const key of Object.keys(payload)) {
			if (key === primaryKey || !Array.isArray(payload[key])) continue;
			arrayPreviews[key] = previewArray(payload[key], Math.min(maxRows, 10));
			if (Object.keys(arrayPreviews).length >= 5) break;
		}
		return {
			...common,
			question: payload.question,
			summary: payload.summary,
			join_method: payload.join_method ?? payload.method,
			sources: payload.sources,
			query_hashes: payload.query_hashes,
			sql: includeQuery ? payload.sql : undefined,
			primary_rows_key: primaryKey,
			preview: primaryKey ? previewArray(payload[primaryKey], maxRows, columns) : undefined,
			additional_previews: arrayPreviews,
		};
	}
	if (artifact.type === "registry_search") {
		return { ...common, query: payload.query, preview: previewArray(payload.results, maxRows, columns) };
	}
	if (artifact.type === "graph_info") {
		return {
			...common,
			shortname: payload.shortname,
			title: payload.title,
			description: payload.description,
			sparql: payload.sparql,
			tpf: payload.tpf,
			named_graph_uri: payload.named_graph_uri,
			included_in_federation: payload.included_in_federation,
			included_in_federation_source: payload.included_in_federation_source,
			aliases: payload.aliases,
		};
	}
	return {
		...common,
		preview: previewArray(payload.rows ?? payload.results ?? payload.joined, maxRows, columns),
		summary: payload.summary,
	};
}

function analysisDir(ctx: ExtensionContext, runId: string): string {
	return join(runDir(ctx, runId), "analysis");
}

function defaultRowsKey(payload: Json): string | undefined {
	return ["rows", "joined", "results"].find((key) => Array.isArray(payload[key]));
}

function artifactRows(payload: Json, rowsKey?: string): Json[] {
	const key = rowsKey ?? defaultRowsKey(payload);
	if (!key) throw new Error("Could not infer rows array key; provide rows_key.");
	const rows = payload[key];
	if (!Array.isArray(rows)) throw new Error(`Artifact key is not an array: ${key}`);
	return rows as Json[];
}

function sqlString(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

function sqlIdentifier(value: string): string {
	return `"${value.replace(/"/g, '""')}"`;
}

function safeTableName(value: string): string {
	const name = sanitize(value).replace(/-/g, "_").replace(/\./g, "_");
	return /^[a-z_]/.test(name) ? name : `t_${name}`;
}

function jsonlText(rows: Json[]): string {
	return rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : "");
}

async function writeDuckdbTableJsonl(ctx: ExtensionContext, runId: string, tableName: string, rows: Json[]): Promise<string> {
	const dir = analysisDir(ctx, runId);
	await mkdir(dir, { recursive: true });
	const file = join(dir, `${safeTableName(tableName)}.jsonl`);
	await writeFile(file, jsonlText(rows), "utf8");
	return file;
}

async function loadArtifactPayload(ctx: ExtensionContext, manifest: WorkbenchManifest, artifact: ArtifactSummary): Promise<Json> {
	const payload = await readJson<Json>(join(runDir(ctx, manifest.run_id), artifact.path));
	if (!payload) throw new Error(`Could not read artifact JSON: ${artifact.path}`);
	return payload;
}

async function runDuckdbJson(sql: string, cwd: string, timeoutMs: number): Promise<Json[]> {
	const { stdout, stderr } = await execFileAsync("duckdb", ["-json", ":memory:", sql], {
		cwd,
		timeout: timeoutMs,
		maxBuffer: 50 * 1024 * 1024,
	});
	if (stderr.trim()) {
		// DuckDB often writes progress/warnings to stderr; preserve hard failures through execFile exceptions.
	}
	const text = stdout.trim();
	if (!text) return [];
	const parsed = JSON.parse(text);
	return Array.isArray(parsed) ? (parsed as Json[]) : [parsed as Json];
}

function stripTrailingSemicolon(sql: string): string {
	return sql.trim().replace(/;+\s*$/, "");
}

function mergeJoinedRows(left: Json, right: Json, rightPrefix: string): Json {
	const row: Json = { ...left };
	for (const [key, value] of Object.entries(right)) {
		if (!(key in row) || row[key] === value) row[key] = value;
		else row[`${rightPrefix}_${key}`] = value;
	}
	return row;
}

function sparqlIri(value: string): string {
	if (!value.trim() || /[<>\s]/.test(value)) throw new Error(`Invalid IRI: ${value}`);
	return `<${value}>`;
}

function sparqlValuesIris(values: string[]): string {
	return values.map(sparqlIri).join(" ");
}

function toNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

function compareCountDesc(left: Json, right: Json, key = "triples"): number {
	return (toNumber(right[key]) ?? -1) - (toNumber(left[key]) ?? -1);
}

function compactIri(iri?: string): string | undefined {
	if (!iri) return undefined;
	const hash = iri.lastIndexOf("#");
	const slash = iri.lastIndexOf("/");
	const idx = Math.max(hash, slash);
	return idx >= 0 && idx < iri.length - 1 ? iri.slice(idx + 1) : iri;
}

function decodedCompactIri(iri?: string): string | undefined {
	const compact = compactIri(iri);
	if (!compact) return undefined;
	try {
		return decodeURIComponent(compact);
	} catch {
		return compact;
	}
}

function isProbablyOpaqueLocalName(value?: string): boolean {
	if (!value) return true;
	const local = value.trim();
	if (!local) return true;
	if (/^[a-f0-9]{16,}$/i.test(local)) return true;
	if (/^[a-z0-9_-]{24,}$/i.test(local) && !/[aeiou]{2}/i.test(local)) return true;
	if (/^[A-Za-z]*\d{8,}[A-Za-z0-9_-]*$/.test(local)) return true;
	if (/^[0-9._-]+$/.test(local)) return true;
	return false;
}

const DEFAULT_LABEL_PREDICATES = [
	"http://www.w3.org/2000/01/rdf-schema#label",
	"http://www.w3.org/2004/02/skos/core#prefLabel",
	"http://schema.org/name",
	"https://schema.org/name",
	"http://purl.org/dc/terms/title",
	"http://purl.org/dc/elements/1.1/title",
	"http://www.w3.org/2004/02/skos/core#altLabel",
	"http://schema.org/identifier",
	"https://schema.org/identifier",
	"http://schema.org/codeValue",
	"https://schema.org/codeValue",
	"http://schema.org/text",
	"https://schema.org/text",
	"http://schema.org/description",
	"https://schema.org/description",
];

function uniqueStrings(values: Array<string | undefined | null>, limit = Number.POSITIVE_INFINITY): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		if (!value || seen.has(value)) continue;
		seen.add(value);
		out.push(value);
		if (out.length >= limit) break;
	}
	return out;
}

function termLabelRank(row: Json): number {
	const predicateRank = DEFAULT_LABEL_PREDICATES.indexOf(row.predicate);
	const predicateScore = predicateRank >= 0 ? predicateRank : DEFAULT_LABEL_PREDICATES.length + 10;
	const label = String(row.label ?? "");
	const emptyPenalty = label.trim() ? 0 : 1000;
	const longPenalty = Math.max(0, label.length - 160) / 10;
	return predicateScore + emptyPenalty + longPenalty;
}

function termLabelMap(rows: Json[]): Map<string, Json[]> {
	const map = new Map<string, Json[]>();
	for (const row of rows) {
		if (!row.term || row.label === undefined || row.label === null) continue;
		const key = String(row.term);
		const bucket = map.get(key) ?? [];
		bucket.push(row);
		map.set(key, bucket);
	}
	for (const bucket of map.values()) bucket.sort((a, b) => termLabelRank(a) - termLabelRank(b));
	return map;
}

function termDisplay(term?: string, labels?: Map<string, Json[]>): Json {
	const local = decodedCompactIri(term);
	const opaque = isProbablyOpaqueLocalName(local);
	const best = term ? labels?.get(term)?.[0] : undefined;
	return {
		label: best?.label ?? local ?? term,
		label_predicate: best?.predicate,
		label_source: best ? "literal" : "iri_local_name",
		local_name: local,
		is_opaque_iri: opaque,
		label_status: best ? "resolved" : opaque ? "unresolved_opaque" : "fallback_local_name",
		alternate_labels: term ? (labels?.get(term) ?? []).slice(1, 6).map((row) => ({ label: row.label, predicate: row.predicate })) : [],
	};
}

function literalDatatypeScore(datatype?: string): number {
	if (!datatype) return 0;
	const local = (compactIri(datatype) ?? datatype).toLowerCase();
	if (["string", "langstring", "str"].includes(local)) return 30;
	if (["anyuri", "anyuri"].includes(local)) return 12;
	if (["integer", "decimal", "float", "double", "date", "datetime", "gyear"].includes(local)) return 4;
	return 8;
}

function predicateLabelScore(predicate?: string): number {
	const local = (compactIri(predicate) ?? predicate ?? "").toLowerCase();
	if (!local) return 0;
	if (["label", "preflabel", "name", "title"].includes(local)) return 100;
	if (["identifier", "id", "codevalue", "code"].includes(local)) return 75;
	if (["symbol", "shortname", "acronym"].includes(local)) return 65;
	if (["text", "description", "body", "reviewbody", "address", "url"].includes(local)) return 45;
	if (local.includes("label") || local.includes("name") || local.includes("title")) return 85;
	if (local.includes("identifier") || local.endsWith("id") || local.includes("code")) return 60;
	if (local.includes("description") || local.includes("text") || local.includes("address")) return 35;
	return 0;
}

function displayPredicateCandidates(properties: Json[], entities?: unknown): Json[] {
	const entityCount = toNumber(entities);
	const candidates: Json[] = [];
	for (const property of properties) {
		const datatypes = property.datatypes ?? [];
		const literalTriples = datatypes.reduce((sum: number, datatype: Json) => sum + (toNumber(datatype.triples) ?? 0), 0);
		const propertyTriples = toNumber(property.triples) ?? literalTriples;
		const predicateScore = predicateLabelScore(property.property);
		const datatypeScore = Math.max(0, ...datatypes.map((datatype: Json) => literalDatatypeScore(datatype.datatype)));
		if (!predicateScore && !datatypeScore) continue;
		const coverage = entityCount && propertyTriples ? propertyTriples / entityCount : undefined;
		const coverageScore = coverage === undefined ? 0 : Math.max(0, Math.min(25, 25 - Math.abs(1 - coverage) * 25));
		const score = predicateScore + datatypeScore + coverageScore;
		if (score < 35) continue;
		candidates.push({
			predicate: property.property,
			predicate_label: property.property_label,
			triples: property.triples,
			literal_triples: literalTriples || undefined,
			coverage: coverage === undefined ? undefined : Number(coverage.toFixed(3)),
			datatype: datatypes[0]?.datatype,
			score: Number(score.toFixed(1)),
		});
	}
	return candidates.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, 8);
}

async function graphSparqlRows(
	graph: RegistryGraph,
	query: string,
	timeoutMs: number,
): Promise<{ query: string; query_final: string; query_hash: string; endpoint_url: string; columns: string[]; rows: Json[] }> {
	if (!graph.sparql) throw new Error(`Graph has no SPARQL endpoint: ${graph.shortname}`);
	const finalQuery = injectFromClauses(query, [graph.named_graph_uri]);
	const raw = await postSparql(graph.sparql, finalQuery, timeoutMs);
	const { columns, rows } = sparqlJsonToRows(raw);
	return { query, query_final: finalQuery, query_hash: sha256(finalQuery), endpoint_url: graph.sparql, columns, rows };
}

async function fetchTermLabels(
	graph: RegistryGraph | undefined,
	terms: string[],
	timeoutMs: number,
	labelPredicates = DEFAULT_LABEL_PREDICATES,
): Promise<{ query: string; query_final: string; query_hash: string; endpoint_url: string; columns: string[]; rows: Json[] } | undefined> {
	if (!graph?.sparql || !terms.length) return undefined;
	const uniqueTerms = uniqueStrings(terms, 750);
	const predicates = uniqueStrings(labelPredicates, 100);
	if (!uniqueTerms.length || !predicates.length) return undefined;
	const limit = Math.max(1000, Math.min(10_000, uniqueTerms.length * predicates.length * 4));
	const query = `PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
PREFIX schema: <http://schema.org/>
PREFIX dct: <http://purl.org/dc/terms/>
SELECT ?term ?predicate ?label
WHERE {
  VALUES ?term { ${sparqlValuesIris(uniqueTerms)} }
  VALUES ?predicate { ${sparqlValuesIris(predicates)} }
  ?term ?predicate ?label .
  FILTER(isLiteral(?label))
}
ORDER BY ?term ?predicate ?label
LIMIT ${limit}`;
	return graphSparqlRows(graph, query, timeoutMs);
}

async function voidSparqlRows(query: string, timeoutMs: number): Promise<{ query: string; query_hash: string; columns: string[]; rows: Json[] }> {
	const raw = await postSparql(DEFAULT_VOID_ENDPOINT, query, timeoutMs);
	const { columns, rows } = sparqlJsonToRows(raw);
	return { query, query_hash: sha256(query), columns, rows };
}

function normalizedCountRow(row: Json): Json {
	const out: Json = { ...row };
	for (const key of [
		"triples",
		"entities",
		"properties",
		"distinctSubjects",
		"distinctObjects",
		"propertyPartitionCount",
		"objectClassPartitionCount",
		"datatypePartitionCount",
		"languagePartitionCount",
	]) {
		if (out[key] !== undefined && out[key] !== null) out[key] = toNumber(out[key]) ?? out[key];
	}
	return out;
}

function compactVoidClass(cls: Json): Json {
	return {
		class: cls.class,
		class_label: cls.class_label ?? compactIri(cls.class),
		class_local_name: cls.class_local_name ?? compactIri(cls.class),
		class_label_source: cls.class_label_source,
		class_label_predicate: cls.class_label_predicate,
		class_label_status: cls.class_label_status,
		class_is_opaque: cls.class_is_opaque,
		triples: cls.triples,
		entities: cls.entities,
		property_partition_count: cls.property_partition_count,
		display_predicate_candidates: cls.display_predicate_candidates ?? [],
		properties: (cls.properties ?? []).map((property: Json) => ({
			property: property.property,
			property_label: property.property_label ?? compactIri(property.property),
			property_local_name: property.property_local_name ?? compactIri(property.property),
			property_label_source: property.property_label_source,
			property_label_predicate: property.property_label_predicate,
			property_label_status: property.property_label_status,
			property_is_opaque: property.property_is_opaque,
			triples: property.triples,
			object_class_partition_count: property.object_class_partition_count,
			datatype_partition_count: property.datatype_partition_count,
			language_partition_count: property.language_partition_count,
			object_classes: (property.object_classes ?? []).map((objectClass: Json) => ({
				object_class: objectClass.object_class,
				object_class_label: objectClass.object_class_label ?? compactIri(objectClass.object_class),
				object_class_local_name: objectClass.object_class_local_name ?? compactIri(objectClass.object_class),
				object_class_label_source: objectClass.object_class_label_source,
				object_class_label_predicate: objectClass.object_class_label_predicate,
				object_class_label_status: objectClass.object_class_label_status,
				object_class_is_opaque: objectClass.object_class_is_opaque,
				triples: objectClass.triples,
			})),
			datatypes: (property.datatypes ?? []).map((datatype: Json) => ({ datatype: datatype.datatype, triples: datatype.triples })),
			languages: (property.languages ?? []).map((language: Json) => ({ language: language.language, triples: language.triples })),
		})),
	};
}

function injectFromClauses(query: string, graphUris: string[]): string {
	if (!graphUris.length) return query;
	if (/\bFROM\b/i.test(query) || /\bGRAPH\b/i.test(query)) return query;
	const clauses = graphUris.map((uri) => `FROM <${uri}>`).join("\n");
	const match = query.match(/\bWHERE\b/i);
	if (!match?.index) return query;
	return `${query.slice(0, match.index).trimEnd()}\n${clauses}\n${query.slice(match.index)}`;
}

function sparqlJsonToRows(data: any): { columns: string[]; rows: Json[] } {
	const columns = data?.head?.vars ?? [];
	const bindings = data?.results?.bindings ?? [];
	const rows = bindings.map((binding: Json) => {
		const row: Json = {};
		for (const col of columns) {
			const cell = binding[col];
			row[col] = cell?.value ?? null;
		}
		return row;
	});
	return { columns, rows };
}

async function postSparql(endpoint: string, query: string, timeoutMs: number): Promise<any> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const body = new URLSearchParams({ query, format: "json" });
		const response = await fetch(endpoint, {
			method: "POST",
			headers: {
				Accept: "application/sparql-results+json, application/json",
				"Content-Type": "application/x-www-form-urlencoded",
			},
			body,
			signal: controller.signal,
		});
		const text = await response.text();
		if (!response.ok) throw new Error(`${response.status} ${response.statusText}: ${text.slice(0, 2000)}`);
		return JSON.parse(text);
	} finally {
		clearTimeout(timeout);
	}
}

function tpfUrl(endpoint: string, pattern: { subject?: string; predicate?: string; object?: string; graph?: string }): string {
	const url = new URL(endpoint);
	for (const [key, value] of Object.entries(pattern)) {
		if (value) url.searchParams.set(key, value);
	}
	return url.toString();
}

function escapeRdfLiteral(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
}

function normalizeDatatypeIri(datatype: string): string {
	const trimmed = datatype.trim();
	if (trimmed.startsWith("<") && trimmed.endsWith(">")) return trimmed.slice(1, -1);
	return trimmed;
}

function rdfLiteralToken(value: string, datatype?: string, language?: string): string {
	if (datatype && language) throw new Error("Use either object_datatype or object_language, not both.");
	if (language && !/^[A-Za-z]+(?:-[A-Za-z0-9]+)*$/.test(language)) {
		throw new Error(`Invalid object_language: ${language}`);
	}
	let token = `"${escapeRdfLiteral(value)}"`;
	if (datatype) token += `^^<${normalizeDatatypeIri(datatype)}>`;
	else if (language) token += `@${language}`;
	return token;
}

function normalizeTpfObject(params: {
	object?: string;
	object_literal?: string;
	object_kind?: "iri" | "literal";
	object_datatype?: string;
	object_language?: string;
}): string | undefined {
	if (params.object_literal !== undefined && params.object !== undefined) {
		throw new Error("Use either object or object_literal, not both.");
	}
	if (params.object_literal !== undefined) {
		return rdfLiteralToken(params.object_literal, params.object_datatype, params.object_language);
	}
	if (params.object === undefined) {
		if (params.object_kind || params.object_datatype || params.object_language) {
			throw new Error("object_kind/object_datatype/object_language require object or object_literal.");
		}
		return undefined;
	}
	if (params.object_datatype || params.object_language) {
		return rdfLiteralToken(params.object, params.object_datatype, params.object_language);
	}
	const object = params.object.trim();
	if (params.object_kind === "literal") {
		return object.startsWith('"') ? object : rdfLiteralToken(params.object);
	}
	if (params.object_kind === "iri" && object.startsWith('"')) {
		throw new Error("object_kind='iri' was supplied, but object looks like an RDF literal. Use object_kind='literal' or object_literal.");
	}
	return params.object;
}

const TPF_ACCEPT = "text/turtle";

interface TpfCardinalityResult {
	totalItems?: number;
	triples?: number;
	cardinality?: number;
	itemsPerPage?: number;
	first?: string;
	next?: string;
	content_type?: string;
	response_bytes: number;
	accept: string;
	parser: string;
	size_class?: "empty" | "small" | "medium" | "large" | "huge";
	planning_advice?: string;
	warnings: string[];
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function numberFromAny(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const match = value.replace(/,/g, "").match(/\d+/);
		return match ? Number(match[0]) : undefined;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			const parsed = numberFromAny(item);
			if (parsed !== undefined) return parsed;
		}
		return undefined;
	}
	if (value && typeof value === "object") {
		const record = value as Json;
		return numberFromAny(record["@value"] ?? record.value ?? record.content);
	}
	return undefined;
}

function stringFromAny(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		for (const item of value) {
			const parsed = stringFromAny(item);
			if (parsed) return parsed;
		}
		return undefined;
	}
	if (value && typeof value === "object") {
		const record = value as Json;
		return stringFromAny(record["@id"] ?? record.value ?? record.href);
	}
	return undefined;
}

function findJsonLdValue<T extends number | string>(
	node: unknown,
	keys: string[],
	coerce: (value: unknown) => T | undefined,
	seen = new Set<object>(),
): T | undefined {
	if (!node || typeof node !== "object") return undefined;
	if (seen.has(node)) return undefined;
	seen.add(node);
	if (Array.isArray(node)) {
		for (const item of node) {
			const found = findJsonLdValue(item, keys, coerce, seen);
			if (found !== undefined) return found;
		}
		return undefined;
	}
	const record = node as Json;
	for (const [key, value] of Object.entries(record)) {
		if (keys.includes(key)) {
			const parsed = coerce(value);
			if (parsed !== undefined) return parsed;
		}
	}
	for (const value of Object.values(record)) {
		const found = findJsonLdValue(value, keys, coerce, seen);
		if (found !== undefined) return found;
	}
	return undefined;
}

function htmlDecode(value: string): string {
	return value
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'");
}

function findRdfNumber(text: string, names: string[]): number | undefined {
	for (const name of names) {
		const escaped = escapeRegex(name);
		const patterns = [
			new RegExp(`(?:^|[\\s;])${escaped}\\s+["']?([\\d,]+)`, "m"),
			new RegExp(`<${escaped}>\\s+["']?([\\d,]+)`, "m"),
			new RegExp(`property=["'][^"']*${escaped}[^"']*["'][^>]*content=["']([\\d,]+)["']`, "i"),
			new RegExp(`content=["']([\\d,]+)["'][^>]*property=["'][^"']*${escaped}[^"']*["']`, "i"),
		];
		for (const pattern of patterns) {
			const match = text.match(pattern)?.[1];
			const parsed = numberFromAny(match);
			if (parsed !== undefined) return parsed;
		}
	}
	return undefined;
}

function findRdfUri(text: string, names: string[]): string | undefined {
	for (const name of names) {
		const escaped = escapeRegex(name);
		const patterns = [
			new RegExp(`${escaped}\\s+<([^>]+)>`, "m"),
			new RegExp(`<${escaped}>\\s+<([^>]+)>`, "m"),
			new RegExp(`property=["'][^"']*${escaped}[^"']*["'][^>]*href=["']([^"']+)["']`, "i"),
			new RegExp(`href=["']([^"']+)["'][^>]*property=["'][^"']*${escaped}[^"']*["']`, "i"),
		];
		for (const pattern of patterns) {
			const match = text.match(pattern)?.[1];
			if (match) return htmlDecode(match);
		}
	}
	return undefined;
}

function classifyCardinality(cardinality?: number): TpfCardinalityResult["size_class"] {
	if (cardinality === undefined) return undefined;
	if (cardinality === 0) return "empty";
	if (cardinality < 1_000) return "small";
	if (cardinality < 100_000) return "medium";
	if (cardinality < 1_000_000) return "large";
	return "huge";
}

function planningAdvice(cardinality?: number): string | undefined {
	const size = classifyCardinality(cardinality);
	if (!size) return undefined;
	if (size === "empty") return "Pattern has no matches; skip dependent SPARQL joins unless probing for schema drift.";
	if (size === "small") return "Small pattern; direct SPARQL joins are usually safe with normal LIMIT/aggregation guardrails.";
	if (size === "medium") return "Medium pattern; use bounded SPARQL queries and aggregate early before joins.";
	if (size === "large") return "Large pattern; prefer staged retrieval, selective filters, or local joins over broad federation joins.";
	return "Huge pattern; avoid broad joins. Filter by identifiers/classes first, aggregate server-side, or stage artifacts and join locally.";
}

async function getTpfCardinality(url: string, timeoutMs: number): Promise<TpfCardinalityResult> {
	const { text, contentType } = await fetchTextResponse(url, timeoutMs, TPF_ACCEPT);
	const responseBytes = Buffer.byteLength(text, "utf8");
	const warnings: string[] = [];
	let totalItems: number | undefined;
	let triples: number | undefined;
	let itemsPerPage: number | undefined;
	let first: string | undefined;
	let next: string | undefined;
	let parser = "rdf-text";

	if (contentType?.includes("json")) {
		parser = "json-ld";
		try {
			const json = JSON.parse(text);
			totalItems = findJsonLdValue(json, ["hydra:totalItems", "http://www.w3.org/ns/hydra/core#totalItems"], numberFromAny);
			triples = findJsonLdValue(json, ["void:triples", "http://rdfs.org/ns/void#triples"], numberFromAny);
			itemsPerPage = findJsonLdValue(json, ["hydra:itemsPerPage", "http://www.w3.org/ns/hydra/core#itemsPerPage"], numberFromAny);
			first = findJsonLdValue(json, ["hydra:first", "http://www.w3.org/ns/hydra/core#first"], stringFromAny);
			next = findJsonLdValue(json, ["hydra:next", "http://www.w3.org/ns/hydra/core#next"], stringFromAny);
		} catch (error) {
			warnings.push(`Could not parse JSON-LD TPF response: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	if (totalItems === undefined) {
		totalItems = findRdfNumber(text, ["hydra:totalItems", "http://www.w3.org/ns/hydra/core#totalItems"]);
	}
	if (triples === undefined) {
		triples = findRdfNumber(text, ["void:triples", "http://rdfs.org/ns/void#triples"]);
	}
	if (itemsPerPage === undefined) {
		itemsPerPage = findRdfNumber(text, ["hydra:itemsPerPage", "http://www.w3.org/ns/hydra/core#itemsPerPage"]);
	}
	if (!first) {
		first = findRdfUri(text, ["hydra:first", "http://www.w3.org/ns/hydra/core#first"]);
	}
	if (!next) {
		next = findRdfUri(text, ["hydra:next", "http://www.w3.org/ns/hydra/core#next"]);
	}

	const cardinality = totalItems ?? triples;
	if (cardinality === undefined) {
		warnings.push("No hydra:totalItems or void:triples value found in the TPF metadata.");
	}

	return {
		totalItems,
		triples,
		cardinality,
		itemsPerPage,
		first,
		next,
		content_type: contentType,
		response_bytes: responseBytes,
		accept: TPF_ACCEPT,
		parser,
		size_class: classifyCardinality(cardinality),
		planning_advice: planningAdvice(cardinality),
		warnings,
	};
}

export default function (pi: ExtensionAPI) {
	const state: WorkbenchState = { writeQueue: Promise.resolve() };

	pi.on("session_start", async (_event, ctx) => {
		await loadState(ctx, state);
		if (state.currentRunId) ctx.ui.setStatus("okn-workbench", `OKN direct ${state.currentRunId}`);
	});

	pi.registerCommand("okn-workbench", {
		description: "Manage direct OKN registry/SPARQL workbench state",
		handler: async (args, ctx) => {
			const [cmd = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			if (cmd === "start") {
				state.currentRunId = undefined;
				state.manifest = undefined;
				const manifest = await ensureRun(ctx, state, rest.join(" ") || undefined);
				ctx.ui.setStatus("okn-workbench", `OKN direct ${manifest.run_id}`);
				ctx.ui.notify(`Started OKN direct workbench run: ${manifest.run_id}`, "info");
				return;
			}
			if (cmd === "status") {
				if (!state.manifest) await loadState(ctx, state);
				ctx.ui.notify(
					state.manifest
						? `OKN direct run: ${state.manifest.run_id}\nArtifacts: ${state.manifest.artifacts.length}\nPath: ${runDir(ctx, state.manifest.run_id)}`
						: "No OKN direct workbench run yet. Use /okn-workbench start [question].",
					"info",
				);
				return;
			}
			if (cmd === "list") {
				const base = join(workbenchBase(ctx), "runs");
				const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
				const runs = await Promise.all(
					entries
						.filter((e) => e.isDirectory())
						.map(async (e) => ({ name: e.name, mtime: (await stat(join(base, e.name)).catch(() => ({ mtimeMs: 0 }))).mtimeMs })),
				);
				runs.sort((a, b) => b.mtime - a.mtime);
				ctx.ui.notify(runs.length ? runs.slice(0, 20).map((r) => r.name).join("\n") : "No OKN direct runs found.", "info");
				return;
			}
			ctx.ui.notify("Commands: /okn-workbench start [question], /okn-workbench status, /okn-workbench list", "info");
		},
	});

	pi.registerTool({
		name: "okn_registry_search",
		label: "OKN Registry Search",
		description: "Search the public OKN registry kgs.yaml directly. Does not use the MCP server.",
		promptSnippet: "Search public OKN registry metadata for relevant graphs",
		promptGuidelines: [
			"Use okn_registry_search to discover OKN graphs directly from the public registry before querying SPARQL endpoints.",
		],
		parameters: Type.Object({
			query: Type.Optional(Type.String({ description: "Search terms, graph name, title, or alias" })),
			top_k: Type.Optional(Type.Number({ description: "Maximum graphs to return", default: 10 })),
			include_descriptions: Type.Optional(Type.Boolean({ description: "Include descriptions in results", default: false })),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], details: { cancelled: true } };
			const { graphs } = await loadRegistry(state);
			const query = params.query ?? "";
			const topK = Math.max(1, Math.min(params.top_k ?? 10, 100));
			const scored = graphs
				.map((graph) => ({ graph, score: graphSearchScore(graph, query) }))
				.filter((item) => !query || item.score > 0)
				.sort((a, b) => b.score - a.score || a.graph.shortname.localeCompare(b.graph.shortname))
				.slice(0, topK);
			const results = scored.map(({ graph, score }) => ({
				shortname: graph.shortname,
				title: graph.title,
				score,
				sparql: graph.sparql,
				tpf: graph.tpf,
				named_graph_uri: graph.named_graph_uri,
				included_in_federation: graph.included_in_federation,
				included_in_federation_source: graph.included_in_federation_source,
				aliases: graph.aliases,
				...(params.include_descriptions ? { description: graph.description } : {}),
			}));
			await enqueue(state, () => appendArtifact(ctx, state, "registry_search", `registry-search-${query || "all"}`, { query, results }, { row_count: results.length }));
			return {
				content: [{ type: "text", text: JSON.stringify({ registry_url: REGISTRY_URL, count: results.length, results }, null, 2) }],
				details: { results, registry_url: REGISTRY_URL },
			};
		},
	});

	pi.registerTool({
		name: "okn_graph_info",
		label: "OKN Graph Info",
		description: "Get endpoint, named graph URI, TPF endpoint, and registry metadata for one OKN graph without MCP.",
		promptSnippet: "Get direct public endpoints and metadata for an OKN graph",
		parameters: Type.Object({ graph_name: Type.String({ description: "Graph shortname, title, or local alias" }) }),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const { graphs } = await loadRegistry(state);
			const graph = resolveGraph(graphs, params.graph_name);
			if (!graph) throw new Error(`Unknown graph: ${params.graph_name}`);
			const info = {
				...graph,
				registry_url: REGISTRY_URL,
				federation_endpoint: FEDERATION_ENDPOINT,
				void_endpoint: DEFAULT_VOID_ENDPOINT,
			};
			await enqueue(state, () => appendArtifact(ctx, state, "graph_info", `graph-info-${graph.shortname}`, info, { graph_name: graph.shortname }));
			return { content: [{ type: "text", text: JSON.stringify(info, null, 2) }], details: info };
		},
	});

	pi.registerTool({
		name: "okn_term_labels",
		label: "OKN Term Labels",
		description: "Resolve human-readable labels for known IRIs using bounded VALUES queries against likely label predicates. Does not use MCP.",
		promptSnippet: "Resolve labels for known OKN IRIs",
		promptGuidelines: [
			"Use okn_term_labels to make opaque class, property, or entity IRIs readable without broad text scans.",
			"Keep IRIs as identifiers; use labels only for display and interpretation.",
		],
		parameters: Type.Object({
			graph_name: Type.String({ description: "Registry graph shortname, title, or alias" }),
			terms: Type.Array(Type.String(), { description: "IRIs to label; queried with a VALUES block" }),
			label_predicates: Type.Optional(Type.Array(Type.String(), { description: "Optional label predicate IRIs; defaults include rdfs:label, skos:prefLabel, schema:name, dct:title, identifiers, descriptions" })),
			timeout_ms: Type.Optional(Type.Number({ description: "SPARQL timeout", default: 120000 })),
			artifact_name: Type.Optional(Type.String({ description: "Optional artifact name hint" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const { graphs } = await loadRegistry(state);
			const graph = resolveGraph(graphs, params.graph_name);
			if (!graph) throw new Error(`Unknown graph: ${params.graph_name}`);
			const terms = uniqueStrings(params.terms ?? [], 750);
			if (!terms.length) throw new Error("Provide at least one term IRI.");
			const labelResult = await fetchTermLabels(graph, terms, params.timeout_ms ?? 120_000, params.label_predicates ?? DEFAULT_LABEL_PREDICATES);
			const rows = labelResult?.rows ?? [];
			const labels = termLabelMap(rows);
			const termSummaries = terms.map((term) => {
				const display = termDisplay(term, labels);
				return {
					term,
					label: display.label,
					label_predicate: display.label_predicate,
					label_source: display.label_source,
					local_name: display.local_name,
					is_opaque_iri: display.is_opaque_iri,
					label_status: display.label_status,
					alternate_labels: display.alternate_labels,
				};
			});
			const summary = {
				terms_requested: terms.length,
				terms_with_labels: termSummaries.filter((term) => term.label_source === "literal").length,
				unresolved_opaque_terms: termSummaries.filter((term) => term.label_status === "unresolved_opaque").length,
				label_rows: rows.length,
			};
			const payload = {
				graph_name: graph.shortname,
				endpoint_url: labelResult?.endpoint_url ?? graph.sparql,
				created_at: nowIso(),
				label_predicates: params.label_predicates ?? DEFAULT_LABEL_PREDICATES,
				summary,
				terms: termSummaries,
				rows,
				query: labelResult?.query,
				query_final: labelResult?.query_final,
				query_hash: labelResult?.query_hash,
			};
			const artifact = await enqueue(state, () =>
				appendArtifact(ctx, state, "term_labels", params.artifact_name ?? `term-labels-${graph.shortname}`, payload, {
					graph_name: graph.shortname,
					endpoint_url: labelResult?.endpoint_url ?? graph.sparql,
					query_hash: labelResult?.query_hash,
					row_count: termSummaries.length,
					columns: ["term", "label", "label_predicate", "label_status"],
				}),
			);
			const result = { graph_name: graph.shortname, artifact, summary, terms: termSummaries };
			return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
		},
	});

	pi.registerTool({
		name: "okn_void_schema",
		label: "OKN VoID Schema",
		description:
			"Query the public okn-void SPARQL endpoint for compact dataset, class partition, property partition, and object/datatype/language partition statistics. Does not use MCP.",
		promptSnippet: "Fetch compact schema/statistics from the OKN VoID endpoint",
		promptGuidelines: [
			"Use okn_void_schema for class/property/object-class statistics before writing exploratory SPARQL against unfamiliar OKN graphs.",
			"Keep compact=true for normal use; full partition rows are saved in the artifact.",
		],
		parameters: Type.Object({
			graph_name: Type.Optional(Type.String({ description: "Registry graph shortname, title, or alias" })),
			dataset_uri: Type.Optional(Type.String({ description: "Explicit VoID dataset URI; overrides graph_name if provided" })),
			class_limit: Type.Optional(Type.Number({ description: "Maximum class partitions to fetch", default: 15 })),
			property_limit_per_class: Type.Optional(Type.Number({ description: "Top property partitions to keep per returned class", default: 8 })),
			object_class_limit_per_property: Type.Optional(Type.Number({ description: "Top object class partitions to keep per property", default: 5 })),
			focus_classes: Type.Optional(Type.Array(Type.String(), { description: "Optional exact class IRIs to fetch instead of the top classes" })),
			include_properties: Type.Optional(Type.Boolean({ description: "Include property partitions under class partitions", default: true })),
			include_object_classes: Type.Optional(Type.Boolean({ description: "Include object class partitions under property partitions", default: true })),
			include_datatypes: Type.Optional(Type.Boolean({ description: "Include datatype and language partitions under property partitions", default: true })),
			include_term_labels: Type.Optional(Type.Boolean({ description: "Resolve class/property/object-class labels with bounded VALUES queries against the graph endpoint", default: true })),
			label_predicates: Type.Optional(Type.Array(Type.String(), { description: "Optional label predicate IRIs for class/property/object-class term label lookup" })),
			term_label_limit: Type.Optional(Type.Number({ description: "Maximum distinct schema terms to resolve labels for", default: 750 })),
			compact: Type.Optional(Type.Boolean({ description: "Return compact response while saving full artifact", default: true })),
			timeout_ms: Type.Optional(Type.Number({ description: "SPARQL timeout", default: 120000 })),
			artifact_name: Type.Optional(Type.String({ description: "Optional artifact name hint" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const { graphs } = await loadRegistry(state);
			const graph = params.graph_name ? resolveGraph(graphs, params.graph_name) : undefined;
			if (params.graph_name && !graph && !params.dataset_uri) throw new Error(`Unknown graph: ${params.graph_name}`);
			const datasetUri = params.dataset_uri ?? graph?.named_graph_uri;
			if (!datasetUri) throw new Error("Provide graph_name or dataset_uri.");
			const timeoutMs = params.timeout_ms ?? 120_000;
			const classLimit = Math.max(1, Math.min(params.class_limit ?? 15, 500));
			const propertyLimit = Math.max(0, Math.min(params.property_limit_per_class ?? 8, 200));
			const objectLimit = Math.max(0, Math.min(params.object_class_limit_per_property ?? 5, 100));
			const focusClasses = (params.focus_classes ?? []).filter(Boolean);
			const includeProperties = params.include_properties !== false;
			const includeObjectClasses = params.include_object_classes !== false;
			const includeDatatypes = params.include_datatypes !== false;
			const includeTermLabels = params.include_term_labels !== false;
			const termLabelLimit = Math.max(0, Math.min(params.term_label_limit ?? 750, 2000));
			const labelPredicates = params.label_predicates ?? DEFAULT_LABEL_PREDICATES;

			const datasetQuery = `PREFIX void: <http://rdfs.org/ns/void#>
PREFIX pav: <http://purl.org/pav/>
PREFIX dct: <http://purl.org/dc/terms/>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT ?dataset
       (MAX(xsd:integer(?triples0)) AS ?triples)
       (MAX(xsd:integer(?entities0)) AS ?entities)
       (MAX(xsd:integer(?properties0)) AS ?properties)
       (MAX(xsd:integer(?distinctSubjects0)) AS ?distinctSubjects)
       (MAX(xsd:integer(?distinctObjects0)) AS ?distinctObjects)
       (SAMPLE(?version0) AS ?version)
       (MAX(?updated0) AS ?updated)
       (SAMPLE(?modified0) AS ?modified)
       (COUNT(DISTINCT ?classPartition) AS ?classPartitionCount)
WHERE {
  BIND(${sparqlIri(datasetUri)} AS ?dataset)
  OPTIONAL { ?dataset void:triples ?triples0 }
  OPTIONAL { ?dataset void:entities ?entities0 }
  OPTIONAL { ?dataset void:properties ?properties0 }
  OPTIONAL { ?dataset void:distinctSubjects ?distinctSubjects0 }
  OPTIONAL { ?dataset void:distinctObjects ?distinctObjects0 }
  OPTIONAL { ?dataset pav:version ?version0 }
  OPTIONAL { ?dataset pav:lastUpdatedOn ?updated0 }
  OPTIONAL { ?dataset dct:modified ?modified0 }
  OPTIONAL { ?dataset void:classPartition ?classPartition }
}
GROUP BY ?dataset`;

			const classFilter = focusClasses.length ? `  VALUES ?class { ${sparqlValuesIris(focusClasses)} }\n` : "";
			const classQuery = `PREFIX void: <http://rdfs.org/ns/void#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT ?classPartition ?class
       (MAX(xsd:integer(?triples0)) AS ?triples)
       (MAX(xsd:integer(?entities0)) AS ?entities)
       (COUNT(DISTINCT ?propertyPartition) AS ?propertyPartitionCount)
WHERE {
  BIND(${sparqlIri(datasetUri)} AS ?dataset)
${classFilter}  ?dataset void:classPartition ?classPartition .
  ?classPartition void:class ?class .
  OPTIONAL { ?classPartition void:triples ?triples0 }
  OPTIONAL { ?classPartition void:entities ?entities0 }
  OPTIONAL { ?classPartition void:propertyPartition ?propertyPartition }
}
GROUP BY ?classPartition ?class
ORDER BY DESC(?triples)
LIMIT ${focusClasses.length ? Math.max(focusClasses.length, classLimit) : classLimit}`;

			const datasetResult = await voidSparqlRows(datasetQuery, timeoutMs);
			const classResult = await voidSparqlRows(classQuery, timeoutMs);
			const dataset = normalizedCountRow(datasetResult.rows[0] ?? { dataset: datasetUri });
			const classRows = classResult.rows.map(normalizedCountRow).sort((a, b) => compareCountDesc(a, b));
			const classPartitions = classRows.map((row) => row.classPartition).filter(Boolean) as string[];

			let propertyResult: { query: string; query_hash: string; columns: string[]; rows: Json[] } | undefined;
			let objectClassResult: { query: string; query_hash: string; columns: string[]; rows: Json[] } | undefined;
			let datatypeResult: { query: string; query_hash: string; columns: string[]; rows: Json[] } | undefined;
			let languageResult: { query: string; query_hash: string; columns: string[]; rows: Json[] } | undefined;
			let selectedProperties: Json[] = [];

			if (includeProperties && classPartitions.length && propertyLimit > 0) {
				const propertyQuery = `PREFIX void: <http://rdfs.org/ns/void#>
PREFIX voide: <http://ldf.fi/void-ext#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT ?classPartition ?propertyPartition ?property
       (MAX(xsd:integer(?triples0)) AS ?triples)
       (MAX(xsd:integer(?distinctSubjects0)) AS ?distinctSubjects)
       (MAX(xsd:integer(?distinctObjects0)) AS ?distinctObjects)
       (COUNT(DISTINCT ?objectClassPartition) AS ?objectClassPartitionCount)
       (COUNT(DISTINCT ?datatypePartition) AS ?datatypePartitionCount)
       (COUNT(DISTINCT ?languagePartition) AS ?languagePartitionCount)
WHERE {
  VALUES ?classPartition { ${sparqlValuesIris(classPartitions)} }
  ?classPartition void:propertyPartition ?propertyPartition .
  ?propertyPartition void:property ?property .
  OPTIONAL { ?propertyPartition void:triples ?triples0 }
  OPTIONAL { ?propertyPartition void:distinctSubjects ?distinctSubjects0 }
  OPTIONAL { ?propertyPartition void:distinctObjects ?distinctObjects0 }
  OPTIONAL { ?propertyPartition voide:objectClassPartition ?objectClassPartition }
  OPTIONAL { ?propertyPartition voide:datatypePartition ?datatypePartition }
  OPTIONAL { ?propertyPartition voide:languagePartition ?languagePartition }
}
GROUP BY ?classPartition ?propertyPartition ?property`;
				propertyResult = await voidSparqlRows(propertyQuery, timeoutMs);
				const propertiesByClass = new Map<string, Json[]>();
				for (const row of propertyResult.rows.map(normalizedCountRow)) {
					const key = row.classPartition;
					if (!key) continue;
					const bucket = propertiesByClass.get(key) ?? [];
					bucket.push(row);
					propertiesByClass.set(key, bucket);
				}
				selectedProperties = classPartitions.flatMap((classPartition) =>
					(propertiesByClass.get(classPartition) ?? []).sort((a, b) => compareCountDesc(a, b)).slice(0, propertyLimit),
				);
			}

			const selectedPropertyPartitions = selectedProperties.map((row) => row.propertyPartition).filter(Boolean) as string[];
			if (includeProperties && includeObjectClasses && selectedPropertyPartitions.length && objectLimit > 0) {
				const objectClassQuery = `PREFIX void: <http://rdfs.org/ns/void#>
PREFIX voide: <http://ldf.fi/void-ext#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT ?propertyPartition ?objectClassPartition ?objectClass
       (MAX(xsd:integer(?triples0)) AS ?triples)
       (MAX(xsd:integer(?entities0)) AS ?entities)
WHERE {
  VALUES ?propertyPartition { ${sparqlValuesIris(selectedPropertyPartitions)} }
  ?propertyPartition voide:objectClassPartition ?objectClassPartition .
  ?objectClassPartition void:class ?objectClass .
  OPTIONAL { ?objectClassPartition void:triples ?triples0 }
  OPTIONAL { ?objectClassPartition void:entities ?entities0 }
}
GROUP BY ?propertyPartition ?objectClassPartition ?objectClass`;
				objectClassResult = await voidSparqlRows(objectClassQuery, timeoutMs);
			}

			if (includeProperties && includeDatatypes && selectedPropertyPartitions.length) {
				const datatypeQuery = `PREFIX void: <http://rdfs.org/ns/void#>
PREFIX voide: <http://ldf.fi/void-ext#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT ?propertyPartition ?datatypePartition ?datatype
       (MAX(xsd:integer(?triples0)) AS ?triples)
WHERE {
  VALUES ?propertyPartition { ${sparqlValuesIris(selectedPropertyPartitions)} }
  ?propertyPartition voide:datatypePartition ?datatypePartition .
  ?datatypePartition voide:datatype ?datatype .
  OPTIONAL { ?datatypePartition void:triples ?triples0 }
}
GROUP BY ?propertyPartition ?datatypePartition ?datatype`;
				const languageQuery = `PREFIX void: <http://rdfs.org/ns/void#>
PREFIX voide: <http://ldf.fi/void-ext#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT ?propertyPartition ?languagePartition ?language
       (MAX(xsd:integer(?triples0)) AS ?triples)
WHERE {
  VALUES ?propertyPartition { ${sparqlValuesIris(selectedPropertyPartitions)} }
  ?propertyPartition voide:languagePartition ?languagePartition .
  ?languagePartition voide:language ?language .
  OPTIONAL { ?languagePartition void:triples ?triples0 }
}
GROUP BY ?propertyPartition ?languagePartition ?language`;
				datatypeResult = await voidSparqlRows(datatypeQuery, timeoutMs);
				languageResult = await voidSparqlRows(languageQuery, timeoutMs);
			}

			const selectedByClass = new Map<string, Json[]>();
			for (const property of selectedProperties) {
				const key = property.classPartition;
				const bucket = selectedByClass.get(key) ?? [];
				bucket.push(property);
				selectedByClass.set(key, bucket);
			}
			const objectByProperty = new Map<string, Json[]>();
			for (const row of (objectClassResult?.rows ?? []).map(normalizedCountRow)) {
				const key = row.propertyPartition;
				const bucket = objectByProperty.get(key) ?? [];
				bucket.push(row);
				objectByProperty.set(key, bucket);
			}
			const datatypeByProperty = new Map<string, Json[]>();
			for (const row of (datatypeResult?.rows ?? []).map(normalizedCountRow)) {
				const key = row.propertyPartition;
				const bucket = datatypeByProperty.get(key) ?? [];
				bucket.push(row);
				datatypeByProperty.set(key, bucket);
			}
			const languageByProperty = new Map<string, Json[]>();
			for (const row of (languageResult?.rows ?? []).map(normalizedCountRow)) {
				const key = row.propertyPartition;
				const bucket = languageByProperty.get(key) ?? [];
				bucket.push(row);
				languageByProperty.set(key, bucket);
			}

			let termLabelResult: { query: string; query_final: string; query_hash: string; endpoint_url: string; columns: string[]; rows: Json[] } | undefined;
			if (includeTermLabels && graph && termLabelLimit > 0) {
				const schemaTerms = uniqueStrings(
					[
						...classRows.map((row) => row.class),
						...selectedProperties.map((row) => row.property),
						...(objectClassResult?.rows ?? []).map((row) => row.objectClass),
					],
					termLabelLimit,
				);
				termLabelResult = await fetchTermLabels(graph, schemaTerms, timeoutMs, labelPredicates);
			}
			const labels = termLabelMap(termLabelResult?.rows ?? []);

			const classes = classRows.map((row) => {
				const classPartition = row.classPartition;
				const classDisplay = termDisplay(row.class, labels);
				const properties = (selectedByClass.get(classPartition) ?? []).map((property) => {
					const propertyPartition = property.propertyPartition;
					const propertyDisplay = termDisplay(property.property, labels);
					return {
						class_partition: classPartition,
						property_partition: propertyPartition,
						property: property.property,
						property_label: propertyDisplay.label,
						property_local_name: propertyDisplay.local_name,
						property_label_source: propertyDisplay.label_source,
						property_label_predicate: propertyDisplay.label_predicate,
						property_label_status: propertyDisplay.label_status,
						property_is_opaque: propertyDisplay.is_opaque_iri,
						triples: property.triples,
						distinct_subjects: property.distinctSubjects,
						distinct_objects: property.distinctObjects,
						object_class_partition_count: property.objectClassPartitionCount,
						datatype_partition_count: property.datatypePartitionCount,
						language_partition_count: property.languagePartitionCount,
						object_classes: (objectByProperty.get(propertyPartition) ?? [])
							.sort((a, b) => compareCountDesc(a, b))
							.slice(0, objectLimit)
							.map((objectClass) => {
								const objectClassDisplay = termDisplay(objectClass.objectClass, labels);
								return {
									object_class_partition: objectClass.objectClassPartition,
									object_class: objectClass.objectClass,
									object_class_label: objectClassDisplay.label,
									object_class_local_name: objectClassDisplay.local_name,
									object_class_label_source: objectClassDisplay.label_source,
									object_class_label_predicate: objectClassDisplay.label_predicate,
									object_class_label_status: objectClassDisplay.label_status,
									object_class_is_opaque: objectClassDisplay.is_opaque_iri,
									triples: objectClass.triples,
									entities: objectClass.entities,
								};
							}),
						datatypes: (datatypeByProperty.get(propertyPartition) ?? [])
							.sort((a, b) => compareCountDesc(a, b))
							.map((datatype) => ({ datatype_partition: datatype.datatypePartition, datatype: datatype.datatype, triples: datatype.triples })),
						languages: (languageByProperty.get(propertyPartition) ?? [])
							.sort((a, b) => compareCountDesc(a, b))
							.map((language) => ({ language_partition: language.languagePartition, language: language.language, triples: language.triples })),
					};
				});
				return {
					class_partition: classPartition,
					class: row.class,
					class_label: classDisplay.label,
					class_local_name: classDisplay.local_name,
					class_label_source: classDisplay.label_source,
					class_label_predicate: classDisplay.label_predicate,
					class_label_status: classDisplay.label_status,
					class_is_opaque: classDisplay.is_opaque_iri,
					triples: row.triples,
					entities: row.entities,
					property_partition_count: row.propertyPartitionCount,
					display_predicate_candidates: displayPredicateCandidates(properties, row.entities),
					properties,
				};
			});

			const queryInfo = {
				dataset: { query_hash: datasetResult.query_hash, columns: datasetResult.columns, row_count: datasetResult.rows.length, query: datasetResult.query },
				classes: { query_hash: classResult.query_hash, columns: classResult.columns, row_count: classResult.rows.length, query: classResult.query },
				...(termLabelResult
					? {
							term_labels: {
								query_hash: termLabelResult.query_hash,
								endpoint_url: termLabelResult.endpoint_url,
								columns: termLabelResult.columns,
								row_count: termLabelResult.rows.length,
								query: termLabelResult.query,
								query_final: termLabelResult.query_final,
							},
						}
					: {}),
				...(propertyResult
					? { properties: { query_hash: propertyResult.query_hash, columns: propertyResult.columns, row_count: propertyResult.rows.length, query: propertyResult.query } }
					: {}),
				...(objectClassResult
					? {
							object_classes: {
								query_hash: objectClassResult.query_hash,
								columns: objectClassResult.columns,
								row_count: objectClassResult.rows.length,
								query: objectClassResult.query,
							},
						}
					: {}),
				...(datatypeResult
					? { datatypes: { query_hash: datatypeResult.query_hash, columns: datatypeResult.columns, row_count: datatypeResult.rows.length, query: datatypeResult.query } }
					: {}),
				...(languageResult
					? { languages: { query_hash: languageResult.query_hash, columns: languageResult.columns, row_count: languageResult.rows.length, query: languageResult.query } }
					: {}),
			};
			const summary = {
				classes_returned: classes.length,
				properties_returned: selectedProperties.length,
				object_class_partitions_returned: objectClassResult?.rows.length ?? 0,
				datatype_partitions_returned: datatypeResult?.rows.length ?? 0,
				language_partitions_returned: languageResult?.rows.length ?? 0,
				term_labels_returned: termLabelResult?.rows.length ?? 0,
				classes_with_literal_labels: classes.filter((cls) => cls.class_label_source === "literal").length,
				unresolved_opaque_classes: classes.filter((cls) => cls.class_label_status === "unresolved_opaque").length,
				classes_with_display_predicate_candidates: classes.filter((cls) => cls.display_predicate_candidates?.length).length,
				limits: {
					class_limit: classLimit,
					property_limit_per_class: propertyLimit,
					object_class_limit_per_property: objectLimit,
					term_label_limit: termLabelLimit,
				},
			};
			const payload = {
				graph_name: graph?.shortname ?? params.graph_name,
				dataset_uri: datasetUri,
				void_endpoint: DEFAULT_VOID_ENDPOINT,
				registry_url: REGISTRY_URL,
				created_at: nowIso(),
				label_predicates: labelPredicates,
				dataset,
				summary,
				classes,
				queries: queryInfo,
			};
			const artifact = await enqueue(state, () =>
				appendArtifact(ctx, state, "void_schema", params.artifact_name ?? `void-schema-${graph?.shortname ?? compactIri(datasetUri) ?? "dataset"}`, payload, {
					graph_name: graph?.shortname ?? params.graph_name,
					endpoint_url: DEFAULT_VOID_ENDPOINT,
					row_count: classes.length,
					columns: ["class", "triples", "entities", "properties"],
				}),
			);
			const response = {
				graph_name: graph?.shortname ?? params.graph_name,
				dataset_uri: datasetUri,
				void_endpoint: DEFAULT_VOID_ENDPOINT,
				dataset,
				summary,
				artifact,
				classes: params.compact === false ? classes : classes.map(compactVoidClass),
			};
			return { content: [{ type: "text", text: JSON.stringify(response, null, 2) }], details: response };
		},
	});

	pi.registerTool({
		name: "okn_artifact_list",
		label: "OKN Artifact List",
		description: "List artifacts from the current or selected OKN direct workbench run without loading full payloads.",
		promptSnippet: "List saved OKN workbench artifacts compactly",
		promptGuidelines: [
			"Use okn_artifact_list to inspect saved run artifacts before re-running queries.",
			"Filter by type or graph_name when a run has many artifacts.",
		],
		parameters: Type.Object({
			run_id: Type.Optional(Type.String({ description: "Workbench run id; defaults to current run" })),
			type: Type.Optional(Type.String({ description: "Optional artifact type filter, e.g. sparql_result, tpf_cardinality, graph_info, local_join_result" })),
			graph_name: Type.Optional(Type.String({ description: "Optional graph_name filter" })),
			limit: Type.Optional(Type.Number({ description: "Maximum artifacts to return", default: 50 })),
			sort: Type.Optional(StringEnum(["id", "created", "created_desc"] as const)),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const manifest = await loadManifestForRun(ctx, state, params.run_id);
			const limit = Math.max(1, Math.min(params.limit ?? 50, 500));
			let artifacts = manifest.artifacts.slice();
			if (params.type) artifacts = artifacts.filter((artifact) => artifact.type === params.type);
			if (params.graph_name) artifacts = artifacts.filter((artifact) => artifact.graph_name === params.graph_name);
			const sort = params.sort ?? "id";
			if (sort === "created") artifacts.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
			else if (sort === "created_desc") artifacts.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
			else artifacts.sort((a, b) => a.id.localeCompare(b.id));
			const returned = artifacts.slice(0, limit).map(compactArtifactSummary);
			const result = {
				run_id: manifest.run_id,
				run_path: runDir(ctx, manifest.run_id),
				question: manifest.question,
				artifact_count: manifest.artifacts.length,
				matched_count: artifacts.length,
				returned: returned.length,
				filters: { type: params.type, graph_name: params.graph_name, sort },
				artifacts: returned,
			};
			return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
		},
	});

	pi.registerTool({
		name: "okn_artifact_preview",
		label: "OKN Artifact Preview",
		description: "Preview one OKN direct workbench artifact without dumping full raw SPARQL JSON or large payloads.",
		promptSnippet: "Preview a saved OKN workbench artifact compactly",
		promptGuidelines: [
			"Use okn_artifact_preview to inspect saved SPARQL rows, TPF cardinality metadata, graph info, or local join summaries.",
			"Keep include_query=false unless the user needs the exact query text.",
		],
		parameters: Type.Object({
			run_id: Type.Optional(Type.String({ description: "Workbench run id; defaults to current run" })),
			artifact_id: Type.Optional(Type.String({ description: "Artifact id or unique id prefix" })),
			path: Type.Optional(Type.String({ description: "Artifact path or basename, alternative to artifact_id" })),
			max_rows: Type.Optional(Type.Number({ description: "Maximum preview rows", default: 10 })),
			columns: Type.Optional(Type.Array(Type.String(), { description: "Optional column subset for row previews" })),
			include_query: Type.Optional(Type.Boolean({ description: "Include SPARQL query_original/query_final for sparql_result artifacts", default: false })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const manifest = await loadManifestForRun(ctx, state, params.run_id);
			const artifact = resolveArtifact(manifest, { artifact_id: params.artifact_id, path: params.path });
			const absPath = join(runDir(ctx, manifest.run_id), artifact.path);
			const payload = await readJson<Json>(absPath);
			if (!payload) throw new Error(`Could not read artifact JSON: ${artifact.path}`);
			const maxRows = Math.max(0, Math.min(params.max_rows ?? 10, 100));
			const preview = previewArtifactPayload(artifact, payload, maxRows, params.columns, params.include_query ?? false);
			const result = { run_id: manifest.run_id, run_path: runDir(ctx, manifest.run_id), artifact_path: artifact.path, ...preview };
			return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
		},
	});

	pi.registerTool({
		name: "okn_duckdb_query",
		label: "OKN DuckDB Query",
		description: "Run a DuckDB SQL query over row arrays from saved OKN workbench artifacts. Saves the result as an artifact.",
		promptSnippet: "Analyze saved OKN artifacts locally with DuckDB SQL",
		promptGuidelines: [
			"Use okn_duckdb_query for local aggregation, filtering, and joins over saved SPARQL/local artifacts instead of re-querying endpoints.",
			"Load artifacts as named tables and write SELECT SQL against those table names.",
		],
		parameters: Type.Object({
			run_id: Type.Optional(Type.String({ description: "Workbench run id; defaults to current run" })),
			tables: Type.Array(
				Type.Object({
					artifact_id: Type.Optional(Type.String({ description: "Artifact id or unique id prefix" })),
					path: Type.Optional(Type.String({ description: "Artifact path or basename, alternative to artifact_id" })),
					table_name: Type.Optional(Type.String({ description: "DuckDB table name; defaults to a sanitized artifact id" })),
					rows_key: Type.Optional(Type.String({ description: "Array key to load; defaults to rows, joined, or results" })),
				}),
				{ description: "Artifacts to load as DuckDB tables" },
			),
			sql: Type.String({ description: "SELECT SQL to run against the loaded tables" }),
			result_limit: Type.Optional(Type.Number({ description: "Maximum rows DuckDB should return and save", default: 1000 })),
			max_return_rows: Type.Optional(Type.Number({ description: "Rows to return to the model", default: 100 })),
			timeout_ms: Type.Optional(Type.Number({ description: "DuckDB timeout", default: 120000 })),
			artifact_name: Type.Optional(Type.String({ description: "Optional artifact name hint" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const manifest = await loadManifestForRun(ctx, state, params.run_id);
			if (!params.tables?.length) throw new Error("Provide at least one artifact table.");
			const tableInfos: Json[] = [];
			const createStatements: string[] = [];
			for (const tableSpec of params.tables) {
				const artifact = resolveArtifact(manifest, { artifact_id: tableSpec.artifact_id, path: tableSpec.path });
				const payload = await loadArtifactPayload(ctx, manifest, artifact);
				const rowsKey = tableSpec.rows_key ?? defaultRowsKey(payload);
				const rows = artifactRows(payload, rowsKey);
				if (!rows.length) throw new Error(`Artifact table has zero rows: ${artifact.id}`);
				const tableName = safeTableName(tableSpec.table_name ?? artifactFileNameWithoutExt(artifact));
				const jsonlPath = await writeDuckdbTableJsonl(ctx, manifest.run_id, tableName, rows);
				createStatements.push(
					`CREATE OR REPLACE TABLE ${sqlIdentifier(tableName)} AS SELECT * FROM read_json_auto(${sqlString(jsonlPath)}, union_by_name=true);`,
				);
				tableInfos.push({
					table_name: tableName,
					artifact_id: artifact.id,
					artifact_path: artifact.path,
					artifact_type: artifact.type,
					rows_key: rowsKey,
					row_count: rows.length,
					jsonl_path: jsonlPath,
				});
			}
			const resultLimit = Math.max(1, Math.min(params.result_limit ?? 1000, 100_000));
			const maxReturnRows = Math.max(1, Math.min(params.max_return_rows ?? 100, 1000));
			const userSql = stripTrailingSemicolon(params.sql);
			const executedSql = `${createStatements.join("\n")}\nSELECT * FROM (${userSql}) AS okn_duckdb_result LIMIT ${resultLimit};`;
			const rows = await runDuckdbJson(executedSql, runDir(ctx, manifest.run_id), params.timeout_ms ?? 120_000);
			const columns = rows[0] ? Object.keys(rows[0]) : [];
			const sqlHash = sha256(executedSql);
			const artifact = await enqueue(state, () =>
				appendArtifact(
					ctx,
					state,
					"duckdb_result",
					params.artifact_name ?? "duckdb-query",
					{
						run_id: manifest.run_id,
						created_at: nowIso(),
						tables: tableInfos,
						sql: params.sql,
						executed_sql: executedSql,
						sql_hash: sqlHash,
						result_limit: resultLimit,
						row_count: rows.length,
						columns,
						rows,
					},
					{ query_hash: sqlHash, row_count: rows.length, columns },
				),
			);
			const result = {
				run_id: manifest.run_id,
				artifact,
				tables: tableInfos.map(({ jsonl_path, ...info }) => info),
				sql_hash: sqlHash,
				columns,
				row_count: rows.length,
				returned_rows: Math.min(rows.length, maxReturnRows),
				rows: rows.slice(0, maxReturnRows),
			};
			return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
		},
	});

	pi.registerTool({
		name: "okn_local_join",
		label: "OKN Local Join",
		description: "Join two saved artifact row arrays by key locally and save the joined rows as an artifact.",
		promptSnippet: "Join saved OKN artifacts locally by explicit keys",
		promptGuidelines: [
			"Use okn_local_join for simple key-based joins over saved artifact rows, e.g. joining SAWGraph and ToxCast rows by dtxsid.",
			"Use okn_duckdb_query instead when the join needs aggregation, filtering, SQL expressions, or multiple tables.",
		],
		parameters: Type.Object({
			run_id: Type.Optional(Type.String({ description: "Workbench run id; defaults to current run" })),
			left_artifact_id: Type.Optional(Type.String({ description: "Left artifact id or unique id prefix" })),
			left_path: Type.Optional(Type.String({ description: "Left artifact path or basename" })),
			left_rows_key: Type.Optional(Type.String({ description: "Left array key; defaults to rows, joined, or results" })),
			right_artifact_id: Type.Optional(Type.String({ description: "Right artifact id or unique id prefix" })),
			right_path: Type.Optional(Type.String({ description: "Right artifact path or basename" })),
			right_rows_key: Type.Optional(Type.String({ description: "Right array key; defaults to rows, joined, or results" })),
			left_key: Type.String({ description: "Join key in left rows" }),
			right_key: Type.String({ description: "Join key in right rows" }),
			join_type: Type.Optional(StringEnum(["inner", "left"] as const)),
			right_prefix: Type.Optional(Type.String({ description: "Prefix for conflicting right-side columns", default: "right" })),
			max_return_rows: Type.Optional(Type.Number({ description: "Rows to return to the model", default: 100 })),
			artifact_name: Type.Optional(Type.String({ description: "Optional artifact name hint" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const manifest = await loadManifestForRun(ctx, state, params.run_id);
			const leftArtifact = resolveArtifact(manifest, { artifact_id: params.left_artifact_id, path: params.left_path });
			const rightArtifact = resolveArtifact(manifest, { artifact_id: params.right_artifact_id, path: params.right_path });
			const leftPayload = await loadArtifactPayload(ctx, manifest, leftArtifact);
			const rightPayload = await loadArtifactPayload(ctx, manifest, rightArtifact);
			const leftRowsKey = params.left_rows_key ?? defaultRowsKey(leftPayload);
			const rightRowsKey = params.right_rows_key ?? defaultRowsKey(rightPayload);
			const leftRows = artifactRows(leftPayload, leftRowsKey);
			const rightRows = artifactRows(rightPayload, rightRowsKey);
			const rightIndex = new Map<string, Json[]>();
			for (const row of rightRows) {
				const key = row[params.right_key];
				if (key === undefined || key === null) continue;
				const k = String(key);
				const bucket = rightIndex.get(k) ?? [];
				bucket.push(row);
				rightIndex.set(k, bucket);
			}
			const joined: Json[] = [];
			let matchedLeftRows = 0;
			let unmatchedLeftRows = 0;
			const joinType = params.join_type ?? "inner";
			for (const left of leftRows) {
				const key = left[params.left_key];
				const matches = key === undefined || key === null ? undefined : rightIndex.get(String(key));
				if (matches?.length) {
					matchedLeftRows += 1;
					for (const right of matches) joined.push(mergeJoinedRows(left, right, params.right_prefix ?? "right"));
				} else {
					unmatchedLeftRows += 1;
					if (joinType === "left") joined.push({ ...left });
				}
			}
			const columns = joined[0] ? Object.keys(joined[0]) : [];
			const summary = {
				left_rows: leftRows.length,
				right_rows: rightRows.length,
				joined_rows: joined.length,
				matched_left_rows: matchedLeftRows,
				unmatched_left_rows: unmatchedLeftRows,
				join_type: joinType,
				left_key: params.left_key,
				right_key: params.right_key,
			};
			const payload = {
				created_at: nowIso(),
				sources: {
					left_artifact: leftArtifact.path,
					right_artifact: rightArtifact.path,
					left_rows_key: leftRowsKey,
					right_rows_key: rightRowsKey,
				},
				join_method: `${joinType} join ${leftArtifact.id}.${params.left_key} to ${rightArtifact.id}.${params.right_key}`,
				summary,
				columns,
				joined,
			};
			const artifact = await enqueue(state, () =>
				appendArtifact(ctx, state, "local_join_result", params.artifact_name ?? `local-join-${leftArtifact.id}-${rightArtifact.id}`, payload, {
					row_count: joined.length,
					columns,
				}),
			);
			const maxReturnRows = Math.max(1, Math.min(params.max_return_rows ?? 100, 1000));
			const result = {
				run_id: manifest.run_id,
				artifact,
				summary,
				columns,
				returned_rows: Math.min(joined.length, maxReturnRows),
				rows: joined.slice(0, maxReturnRows),
			};
			return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
		},
	});

	pi.registerTool({
		name: "okn_sparql_query",
		label: "OKN SPARQL Query",
		description:
			"Execute SPARQL directly against a public OKN per-graph endpoint or the unified federation endpoint. Saves full raw result artifacts locally. Does not use MCP.",
		promptSnippet: "Query OKN public SPARQL endpoints directly and save artifacts",
		promptGuidelines: [
			"Use okn_sparql_query instead of MCP OKN query tools when the user wants direct public endpoint access or traceable local artifacts.",
			"Before broad OKN queries, use okn_tpf_cardinality to estimate large triple patterns when possible.",
		],
		parameters: Type.Object({
			query_string: Type.String({ description: "SPARQL query string" }),
			graph_name: Type.Optional(Type.String({ description: "Registry graph shortname; used to pick endpoint and named graph URI" })),
			access_mode: Type.Optional(StringEnum(["per_graph", "federation", "custom"] as const)),
			endpoint_url: Type.Optional(Type.String({ description: "Custom SPARQL endpoint when access_mode=custom" })),
			inject_from: Type.Optional(Type.Boolean({ description: "Inject FROM <named graph> if graph_name is set and query lacks FROM/GRAPH", default: true })),
			max_return_rows: Type.Optional(Type.Number({ description: "Rows to return to the LLM; full result is saved as artifact", default: 100 })),
			timeout_ms: Type.Optional(Type.Number({ description: "HTTP timeout", default: 120000 })),
			artifact_name: Type.Optional(Type.String({ description: "Optional artifact name hint" })),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], details: { cancelled: true } };
			const { graphs } = await loadRegistry(state);
			const graph = params.graph_name ? resolveGraph(graphs, params.graph_name) : undefined;
			const mode = params.access_mode ?? (graph ? "per_graph" : "federation");
			let endpoint = params.endpoint_url;
			if (mode === "federation") endpoint = FEDERATION_ENDPOINT;
			else if (mode === "per_graph") endpoint = graph?.sparql;
			if (!endpoint) throw new Error("No endpoint_url available; provide graph_name or endpoint_url.");

			const graphUris = graph && params.inject_from !== false ? [graph.named_graph_uri] : [];
			const finalQuery = injectFromClauses(params.query_string, graphUris);
			const queryHash = sha256(finalQuery);
			const raw = await postSparql(endpoint, finalQuery, params.timeout_ms ?? 120_000);
			const { columns, rows } = sparqlJsonToRows(raw);
			const maxRows = Math.max(1, Math.min(params.max_return_rows ?? 100, 1000));
			const artifact = await enqueue(state, () =>
				appendArtifact(
					ctx,
					state,
					"sparql_result",
					params.artifact_name ?? `sparql-${graph?.shortname ?? mode}`,
					{
						graph_name: graph?.shortname,
						endpoint_url: endpoint,
						access_mode: mode,
						registry_url: REGISTRY_URL,
						federation_endpoint: FEDERATION_ENDPOINT,
						query_original: params.query_string,
						query_final: finalQuery,
						query_hash: queryHash,
						columns,
						row_count: rows.length,
						rows,
						raw,
					},
					{
						graph_name: graph?.shortname,
						endpoint_url: endpoint,
						query_hash: queryHash,
						row_count: rows.length,
						columns,
					},
				),
			);
			const summary = {
				graph_name: graph?.shortname,
				endpoint_url: endpoint,
				access_mode: mode,
				query_hash: queryHash,
				columns,
				row_count: rows.length,
				returned_rows: Math.min(rows.length, maxRows),
				artifact,
				rows: rows.slice(0, maxRows),
			};
			return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }], details: summary };
		},
	});

	pi.registerTool({
		name: "okn_tpf_cardinality",
		label: "OKN TPF Cardinality",
		description:
			"Estimate cardinality for a triple pattern using a graph's public Triple Pattern Fragments endpoint. Returns parsed metadata only, not raw RDF/HTML. Does not use MCP.",
		promptSnippet: "Estimate OKN triple-pattern cardinality via public TPF endpoint",
		promptGuidelines: [
			"Use okn_tpf_cardinality before broad SPARQL joins; it parses hydra:totalItems/void:triples and keeps raw TPF RDF/HTML out of model context.",
			"Use object_literal for literal-object TPF patterns, e.g. object_literal='hitcall'. Use object for IRI objects.",
			"Do not manually fetch raw TPF pages unless debugging parser behavior.",
		],
		parameters: Type.Object({
			graph_name: Type.Optional(Type.String({ description: "Registry graph shortname" })),
			tpf_url: Type.Optional(Type.String({ description: "Custom TPF endpoint" })),
			subject: Type.Optional(Type.String()),
			predicate: Type.Optional(Type.String()),
			object: Type.Optional(
				Type.String({
					description:
						"Object term. By default this is treated as an IRI/exact TPF object token. For plain literals, prefer object_literal or set object_kind='literal'.",
				}),
			),
			object_literal: Type.Optional(Type.String({ description: "Plain literal object value; the tool will quote/escape it for the TPF endpoint." })),
			object_kind: Type.Optional(StringEnum(["iri", "literal"] as const)),
			object_datatype: Type.Optional(Type.String({ description: "Optional datatype IRI for object_literal or object treated as a literal." })),
			object_language: Type.Optional(Type.String({ description: "Optional language tag for object_literal or object treated as a literal." })),
			graph: Type.Optional(Type.String({ description: "Optional named graph parameter if supported" })),
			timeout_ms: Type.Optional(Type.Number({ default: 30000 })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const { graphs } = await loadRegistry(state);
			const graphInfo = params.graph_name ? resolveGraph(graphs, params.graph_name) : undefined;
			const endpoint = params.tpf_url ?? graphInfo?.tpf;
			if (!endpoint) throw new Error("No TPF endpoint available; provide graph_name or tpf_url.");
			const effectivePattern = {
				subject: params.subject,
				predicate: params.predicate,
				object: normalizeTpfObject(params),
				graph: params.graph,
			};
			const url = tpfUrl(endpoint, effectivePattern);
			const cardinality = await getTpfCardinality(url, params.timeout_ms ?? 30_000);
			const result = { graph_name: graphInfo?.shortname, tpf_url: url, pattern: params, effective_pattern: effectivePattern, ...cardinality };
			await enqueue(state, () =>
				appendArtifact(ctx, state, "tpf_cardinality", `tpf-${graphInfo?.shortname ?? "custom"}`, result, {
					graph_name: graphInfo?.shortname,
					endpoint_url: endpoint,
					row_count: cardinality.cardinality,
				}),
			);
			return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
		},
	});
}
