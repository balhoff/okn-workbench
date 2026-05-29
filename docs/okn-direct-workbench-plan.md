# OKN Direct Workbench — Implementation Plan

## Purpose

Build a great Proto-OKN exploration, query, and analysis workspace in pi that avoids the Proto-OKN MCP server for core operations. The workspace should use public Fabric surfaces directly:

- OKN registry YAML
- per-KG SPARQL endpoints
- unified federation SPARQL endpoint
- per-KG Triple Pattern Fragments (TPF) endpoints
- `okn-void` schema/statistics graph
- local artifact-based analysis

This plan complements `docs/okn-trace-plan.md`. The trace plan focuses on provenance and reruns; this direct workbench plan focuses on public endpoint discovery, query planning, federation, cardinality estimation, and local analysis without MCP.

## Current state

Implemented:

- Project-local pi extension: `.pi/extensions/okn-workbench/`
- Project skill: `.pi/skills/okn-direct/SKILL.md`
- Workspace overview: `docs/okn-direct-workspace.md`

Current extension tools:

- `okn_registry_search`
- `okn_graph_info`
- `okn_sparql_query`
- `okn_tpf_cardinality`

Current commands:

- `/okn-workbench start [question]`
- `/okn-workbench status`
- `/okn-workbench list`

Current artifact layout:

```text
.pi/okn-workbench/runs/<run-id>/
  manifest.json
  artifacts/*.json
```

## Design principles

1. **No MCP dependency for core work** — all discovery/query/analysis should be possible from public URLs.
2. **Public source of truth** — registry and `okn-void` should be treated as canonical; local alias maps are temporary.
3. **Trace everything useful** — every query, cardinality check, schema lookup, and local transform should produce an artifact with hashes and metadata.
4. **Plan before broad queries** — use TPF cardinality and `okn-void` stats before high-cardinality SPARQL joins.
5. **Use the right execution mode** — per-KG SPARQL for local graph exploration, federation SPARQL for bounded cross-graph filtering, local joins for traceable analysis and large intermediates.
6. **Keep model context small** — return summaries to the LLM, save full results to artifacts.
7. **Make query templates executable** — query motifs should be concrete, parameterized, and tested.
8. **Prefer explicit graph scoping** — federation queries should use `GRAPH <named_graph_uri> { ... }` unless there is a specific reason not to.

## Milestones

### Phase 1 — Stabilize direct registry and endpoint discovery

Goal: make direct graph discovery robust enough to replace MCP discovery for day-to-day use.

Tasks:

- Improve registry parsing beyond the current minimal YAML parser.
  - Option A: add a small dependency/package for YAML parsing.
  - Option B: add a more complete lightweight parser for the registry subset.
- Cache registry downloads under `.pi/okn-workbench/cache/` with timestamp and SHA-256.
- Add `okn_registry_refresh` command/tool.
- Add `okn_registry_get` tool for exact graph lookup.
- Record registry URL, retrieval timestamp, and content hash in run manifests.
- Expose registry graph count and parsed-field coverage in `/okn-workbench status`.

Acceptance criteria:

- `okn_registry_search` reliably finds graph shortnames, titles, aliases, descriptions, SPARQL endpoints, TPF endpoints, and stats links.
- Exact graph lookup works for shortname, title, and aliases.
- A user can inspect what registry version/content hash was used for a run.

### Phase 2 — First-class `okn-void` schema/statistics access

Goal: query schema-like statistics directly from `okn-void` rather than using MCP schema tools.

Add tools:

- [x] `okn_void_schema` first pass
  - input: `graph_name` or `dataset_uri`, `compact`, optional limits
  - output: dataset size stats, class partitions, property partitions, object-class/datatype/language partitions, counts when available
  - includes first-pass class/property/object-class label resolution and entity display-predicate candidates for opaque-IRI graphs
- [x] `okn_term_labels` first pass
  - input: `graph_name`, exact term IRIs, optional label predicates
  - output: resolved labels, label predicates, local names, opaque-IRI flags, unresolved-opaque warnings
- [ ] `okn_void_query`
  - direct query helper for the `okn-void` endpoint
- `okn_schema_summary`
  - generates a compact agent-facing schema card from `okn-void` + registry metadata

Tasks:

- [x] Determine the canonical `okn-void` dataset URI for each KG from the registry/named graph URI convention.
- [x] Implement robust VoID queries for:
  - class partitions
  - property partitions
  - object class partitions
  - datatype/language partitions
  - triples/entities/properties/distinct subject/object counts
- [x] Save all `okn-void` query metadata/results as artifacts.
- [x] Resolve common schema term labels with bounded `VALUES` queries against per-graph endpoints.
- [x] Add heuristics for likely entity display predicates based on literal property partitions, predicate names, datatypes, and coverage.
- [ ] Add schema report sections to workbench manifests/reports.

Acceptance criteria:

- [x] For a KG like `sawgraph` or `biobricks-toxcast`, the agent can fetch compact schema/stats without MCP.
- [x] Schema outputs include source endpoint, query hashes, graph URI, row counts, and artifact paths.
- [x] Schema outputs preserve IRIs but expose display labels/status for opaque class/property/object-class IRIs.

### Phase 3 — Federation-aware query planning

Goal: make cross-graph queries against `https://frink.apps.renci.org/federation/sparql` easier and safer.

Add tools:

- `okn_federation_query_template`
  - inputs: graph names, optional selected variables/patterns
  - output: SPARQL scaffold with explicit `GRAPH` blocks
- `okn_federation_smoke_test`
  - checks that named graph URIs are present and queryable
- `okn_federation_query`
  - wrapper around `okn_sparql_query` with federation defaults and explicit graph metadata

Tasks:

- Verify which registry KGs are included in the federation endpoint.
- Add federation membership to graph info artifacts.
- Prefer `GRAPH <named_graph_uri>` blocks for multi-graph queries.
- Add warnings when a federation query lacks `GRAPH` or `FROM`.
- Add query-size guardrails: require `LIMIT` unless query is aggregate-only.

Acceptance criteria:

- A user can ask for a two-graph query scaffold and get valid SPARQL with the correct graph URIs.
- Small cross-graph joins can be executed directly against the federation endpoint and saved as artifacts.
- Unsafe federation queries trigger warnings before execution.

### Phase 4 — TPF cardinality planning

Goal: make cardinality checks a normal part of agent planning before broad queries.

Enhance `okn_tpf_cardinality`:

- [x] Content-negotiate RDF instead of accepting default HTML.
- [x] Parse and return compact metadata only:
  - `hydra:totalItems`
  - `void:triples`
  - `hydra:itemsPerPage`
  - first/next page URLs when present
- [x] Keep raw TPF RDF/HTML out of model context and compact artifacts by default.
- [x] Add literal-object convenience (`object_literal`, optional datatype/language) so agents do not have to hand-write RDF literal tokens.
- [ ] Support batches of triple patterns.
- [x] Save cardinality checks with pattern metadata and hashes.
- [x] Add derived query-planning advice:
  - small / medium / large / huge
  - whether to use per-KG SPARQL, federation, or local staged retrieval

Add tool:

- `okn_plan_patterns`
  - accepts candidate triple patterns and returns TPF cardinalities plus execution recommendations

Acceptance criteria:

- Before querying high-cardinality predicates like `coso:ofSubstance`, the agent can estimate size and choose a staged plan.
- Reports include cardinality checks used to justify query strategy.

### Phase 5 — Local artifact analysis with DuckDB

Goal: support transparent local joins and analysis over retrieved SPARQL artifacts.

Add tools:

- [x] `okn_artifact_list`
- [x] `okn_artifact_preview`
- [ ] `okn_duckdb_load_artifacts`
- [x] `okn_duckdb_query` first-pass, loads artifact arrays as temporary DuckDB tables and saves query results
- [x] `okn_local_join` first-pass key-based local join tool

Tasks:

- Normalize SPARQL JSON rows into tabular JSONL/CSV artifacts.
- Optionally create a per-run DuckDB database:

```text
.pi/okn-workbench/runs/<run-id>/analysis.duckdb
```

- [x] Load selected artifact row arrays into DuckDB tables for each query.
- [x] Store SQL queries, result tables, row counts, and hashes.
- [x] Support simple joins by explicit keys with `okn_local_join`.
- [ ] Support persisted DuckDB tables/databases across multiple tool calls.
- [ ] Support reusable extraction expressions, e.g. DTXSID regex from URIs.

Acceptance criteria:

- The PFAS SAWGraph/ToxCast example can be reproduced without ad hoc Python scripts.
- Local SQL is recorded as an executable artifact step.
- The final answer can cite source artifacts, local SQL, and joined result artifacts.

### Phase 6 — Query template and motif library

Goal: capture reusable graph-specific query patterns locally while the registry evolves.

Add files:

```text
.pi/okn-query-templates/
  sawgraph.yaml
  biobricks-toxcast.yaml
  ...
```

Add tools:

- `okn_template_list`
- `okn_template_get`
- `okn_template_render`
- `okn_template_run`

Initial templates:

- SAWGraph PFAS observations by DTXSID
- SAWGraph sample material breakdown for substances
- ToxCast chemical by DTXSID
- ToxCast hitcall evidence by DTXSID
- ToxCast top hit assays across a DTXSID set
- Federation scaffold joining SAWGraph substances to ToxCast chemicals by DTXSID

Acceptance criteria:

- Common OKN tasks start from tested templates rather than exploratory probing.
- Templates record expected columns and safety limits.
- Templates can later be migrated into the public registry.

### Phase 7 — Workbench reports and trace integration

Goal: generate readable, reproducible reports from direct workbench artifacts.

Add commands/tools:

- `/okn-workbench report [run-id]`
- `okn_workbench_report`
- `okn_workbench_export_prov`

Tasks:

- Generate `report.md` for each run.
- Include:
  - question
  - registry version/hash
  - graphs used
  - endpoints used
  - TPF cardinality checks
  - SPARQL queries and hashes
  - local SQL/transforms
  - artifact table
  - final conclusions/caveats
- Coordinate with `okn-trace` so direct workbench reports can be linked from trace reports.

Acceptance criteria:

- A completed direct OKN analysis produces a readable `report.md` plus machine-readable manifest.
- Reports are useful even outside pi.

### Phase 8 — Rerun and diff

Goal: make direct analyses tweakable and rerunnable.

Add commands/tools:

- `/okn-workbench rerun <run-id>`
- `/okn-workbench rerun <run-id> --from <artifact-or-step-id>`
- `/okn-workbench diff <run-a> <run-b>`

Tasks:

- Evolve the manifest from an artifact list into an executable step DAG.
- Store all inputs needed to rerun:
  - registry version/hash
  - endpoint URL
  - query string
  - query mode
  - timeout/limits
  - local SQL/scripts
- Diff:
  - query text/hash
  - row counts
  - artifact hashes
  - selected result summaries

Acceptance criteria:

- A user can edit a query or SQL step and rerun the analysis.
- Differences between two runs are clear and attributable.

### Phase 9 — Registry feedback loop

Goal: use local experience to improve the public registry.

Tasks:

- Promote local aliases into registry PRs.
- Promote local query templates into registry query-template sidecars.
- Promote identifier patterns and join hints from observed successful joins.
- Generate a `registry-enhancement-suggestions.md` artifact from workbench runs.

Acceptance criteria:

- Useful local discoveries become proposed public metadata improvements.
- MCP, skills, extensions, notebooks, and other clients can consume the improved registry instead of duplicating local knowledge.

## Near-term priority order

Recommended next implementation sequence:

1. improved `okn_tpf_cardinality` with batch mode and planning advice
2. `okn_federation_query_template`
3. `/okn-workbench report`
4. initial local query template library for SAWGraph + ToxCast

Completed from the original near-term list:

- [x] `okn_void_schema` first pass
- [x] `okn_term_labels` first pass
- [x] `okn_artifact_list` / `okn_artifact_preview`
- [x] `okn_duckdb_query` / `okn_local_join` first pass

This order gives the fastest path to a genuinely useful no-MCP OKN workbench.

## Open technical questions

1. Which registry KGs are present in the unified federation endpoint?
2. Are inferred named graph URIs always `https://purl.org/okn/frink/kg/<shortname>`?
3. How should `okn_void_schema` evolve beyond the first-pass top-N class/property/object-class summary?
4. Should the extension include a YAML parser dependency, or should registry metadata be converted to JSON upstream?
5. Should DuckDB be an extension dependency or invoked through a local CLI/Python fallback?
6. How should direct workbench manifests align with `okn-trace` manifests?
7. Should query templates live first in `.pi/okn-query-templates/`, the public registry, or both?
