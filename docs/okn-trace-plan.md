# OKN Trace for pi — Milestone Plan

## Vision

Use pi as a transparent, reproducible workbench for Proto-OKN cross-graph exploration. A cross-graph answer should be accompanied by a durable trace that records which knowledge graphs were consulted, how they were queried, what artifacts were retrieved, how local joins/transforms were performed, and how final conclusions were derived.

The trace should be useful to humans during exploration and executable enough to be edited and re-run later.

## Desired end state

For each OKN exploration, pi should produce:

- a human-readable trace report (`report.md`)
- an executable workflow manifest (`manifest.json`)
- append-only event log (`steps.jsonl`)
- raw and derived artifacts under `artifacts/`
- exact SPARQL queries and local SQL/Python transformations
- row counts, columns, graph names, query settings, hashes, timestamps, and tool call IDs
- a provenance DAG showing dependencies between routing, schemas, queries, joins, and final analysis
- optional PROV-O JSON-LD / RO-Crate export for external provenance tooling

## Trace model

A trace run is a directory:

```text
.pi/okn-traces/<run-id>/
  manifest.json
  steps.jsonl
  report.md
  artifacts/
    <step-id>-input.json
    <step-id>-result.json
    ...
```

A trace step should capture:

- `id`: stable step identifier
- `type`: tool call, local transform, join, report, etc.
- `operation`: e.g. `okn_query`, `okn_multi_graph_query`, `okn_get_schema`
- `graph` / `graphs`: graph(s) involved when known
- `started_at` / `ended_at`
- `input_ref` / `output_ref`
- `input_sha256` / `output_sha256`
- `columns`, `row_count`, error state, and summary metadata
- `depends_on`: later milestone; explicit DAG dependencies
- exact query or executable transform code where applicable

## Milestones

### Phase 1 — Passive recorder

Goal: capture OKN MCP activity without changing the user's workflow.

Features:

- project-local pi extension at `.pi/extensions/okn-trace/`
- `/okn-trace start [question]` to begin a run
- `/okn-trace status` to inspect current run
- `/okn-trace stop` to close current run and generate a report
- `/okn-trace report [run-id]` to regenerate/show a report
- `/okn-trace list` to list trace runs
- automatic trace start when an OKN MCP call is detected and no trace is active
- passive capture of OKN MCP `tool_call` and `tool_result` events
- write `manifest.json`, `steps.jsonl`, input artifacts, result artifacts, hashes, row counts/columns when detectable
- generate a Markdown `report.md` with graph/tool/query details and a simple Mermaid flow diagram

Acceptance criteria:

- Running OKN MCP calls through pi creates a trace run under `.pi/okn-traces/`.
- Each OKN call produces an input artifact and a result artifact.
- The manifest contains step summaries with timestamps, operation names, artifact refs, hashes, and result summaries.
- `/okn-trace report` produces a readable report that points to exact artifacts.

### Phase 2 — First-class trace tools

Goal: make traceability intentional rather than only passive.

Add LLM-callable tools:

- `okn_trace_start`
- `okn_trace_route`
- `okn_trace_schema`
- `okn_trace_query`
- `okn_trace_multi_query`
- `okn_trace_join_strategy`
- `okn_trace_report`

These tools should wrap OKN MCP operations, require explicit purpose/rationale fields, and record richer semantic metadata than passive observation can infer.

Acceptance criteria:

- The agent can complete a cross-graph question using only trace-aware OKN tools.
- Each query step records purpose, graph, exact SPARQL, selected output columns, row counts, and artifacts.
- The report clearly explains why each graph was used.

### Phase 3 — Local analysis and joins

Goal: support transparent analysis over locally retrieved graph results.

Add local analysis tools:

- `okn_trace_local_sql` using DuckDB
- `okn_trace_join` for explicit joins across artifacts
- optional `okn_trace_local_python` for scripted analysis

Preferred data formats:

- JSONL for raw API results
- Parquet and/or DuckDB tables for local analysis
- CSV export for quick inspection

Acceptance criteria:

- Cross-graph joins are represented as executable SQL or script steps.
- Join keys and identifier namespaces are recorded explicitly.
- Derived artifacts are hashed and referenced from the manifest.

### Phase 4 — Editable and re-runnable workflows

Goal: make the trace manifest executable.

Add commands:

- `/okn-rerun <run-id>`
- `/okn-rerun <run-id> --from <step-id>`
- `/okn-trace edit <run-id>`
- `/okn-diff <run-a> <run-b>`

Acceptance criteria:

- A user can edit a SPARQL query or join SQL in `manifest.json` and re-run the workflow.
- Re-runs preserve prior artifacts and create a new run or revision.
- Diffs show changed queries, row counts, hashes, and conclusions.

### Phase 5 — Provenance export

Goal: make traces portable and interoperable.

Exports:

- PROV-O JSON-LD
- RO-Crate
- optional CWL-ish workflow description

Acceptance criteria:

- External tools can inspect entities, activities, agents, and derivation links.
- Each artifact can be traced back to the query/tool/local transform that generated it.

## Design principles

1. **The answer is not enough.** The useful product is answer + queries + artifacts + joins + provenance.
2. **Prefer executable transformations.** Joins and filters should be SQL/Python, not just prose.
3. **Keep raw results.** Never only store summarized outputs.
4. **Hash artifacts.** Hashes make reruns and diffs meaningful.
5. **Support exploration first.** Passive tracing should work even when the user/agent is improvising.
6. **Make the happy path structured.** Trace-aware tools should guide the agent toward reproducible workflows.
7. **Use pi's session tree, but keep bulky trace artifacts outside the LLM context.** Store small summaries in-session only when helpful.

## Immediate implementation target

Start with Phase 1 in this workspace:

- create `.pi/extensions/okn-trace/index.ts`
- implement passive OKN MCP event detection
- implement trace file layout and commands
- generate initial reports
