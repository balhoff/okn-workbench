# Direct OKN exploration workspace

This workspace is set up to explore Proto-OKN without using the Proto-OKN MCP server. It uses public Fabric surfaces directly:

- OKN registry YAML
- per-KG SPARQL endpoints
- unified federation SPARQL endpoint
- per-KG Triple Pattern Fragments endpoints
- `okn-void` schema/statistics endpoint

## Project components

### pi extension: `.pi/extensions/okn-workbench/`

Provides direct public-endpoint tools:

- `okn_registry_search`
- `okn_graph_info`
- `okn_sparql_query`
- `okn_tpf_cardinality`
- `okn_void_schema`
- `okn_term_labels`
- `okn_artifact_list`
- `okn_artifact_preview`
- `okn_local_join`
- `okn_duckdb_query`

And commands:

```text
/okn-workbench start [question]
/okn-workbench status
/okn-workbench list
```

Artifacts are saved under:

```text
.pi/okn-workbench/runs/<run-id>/
  manifest.json
  artifacts/*.json
```

### pi skill: `.pi/skills/okn-direct/SKILL.md`

Teaches the agent a direct workflow:

1. Start a workbench run.
2. Search public registry.
3. Inspect graph endpoint metadata.
4. Discover schema/statistics with `okn_void_schema`, including class/property labels and likely display predicates.
5. Use `okn_term_labels` for exact opaque class/property/entity IRIs that remain hard to interpret.
6. Estimate cardinality with TPF.
7. Query per-KG or federation SPARQL directly.
8. Save artifacts.
9. List/preview saved artifacts before re-running work.
10. Join locally for traceable analysis.
11. Report endpoints, graph URIs, query hashes, row counts, and caveats.

## Access surfaces

### Registry

```text
https://raw.githubusercontent.com/frink-okn/okn-registry/refs/heads/main/docs/registry/kgs.yaml
```

Use it to discover:

- graph `shortname`
- graph title and description
- per-KG SPARQL endpoint
- per-KG TPF endpoint
- stats pages
- homepage/funding/contact metadata

### Federation endpoint

```text
https://frink.apps.renci.org/federation/sparql
```

Use for cross-graph SPARQL when server-side filtering is beneficial. Prefer explicit `GRAPH` blocks:

```sparql
SELECT ?s ?o WHERE {
  GRAPH <https://purl.org/okn/frink/kg/sawgraph> {
    ?s ?p ?o .
  }
}
LIMIT 10
```

### Per-KG endpoints

Use for graph-local exploration. These are listed in `kgs.yaml` under `sparql`.

### TPF endpoints

Use to estimate cardinality of triple patterns before expensive SPARQL joins. Prefer the `okn_tpf_cardinality` tool rather than manually fetching pages: the tool content-negotiates RDF and returns only compact parsed metadata, avoiding raw TPF RDF/HTML in model context.

Example endpoint:

```text
https://apps.okn.us/ldf/sawgraph?predicate=http%3A%2F%2Fw3id.org%2Fcoso%2Fv1%2Fcontaminoso%23ofSubstance
```

The RDF response includes metadata such as:

```turtle
hydra:totalItems 705437;
void:triples 705437;
hydra:itemsPerPage 100;
```

The workbench tool extracts these values and stores a compact artifact instead of returning the raw page.

For object filters, use `object` for IRI objects and `object_literal` for literal objects. For example, a TPF pattern for `?output rdfs:label "hitcall"` should use `object_literal="hitcall"`, not `object="hitcall"`.

### `okn-void`

Use for schema/statistics discovery. Prefer `okn_void_schema(graph_name="...")` for compact dataset/class/property/object-class summaries. The tool also tries to resolve class/property/object-class labels from the graph endpoint and suggests likely display predicates for entity instances. Endpoint:

```text
https://apps.okn.us/okn-void/sparql
```

The registry contains a KG entry for `okn-void`.

`okn_void_schema` queries VoID and VoID extension terms including:

- `void:triples`, `void:entities`, `void:properties`, `void:distinctSubjects`, `void:distinctObjects`
- `void:classPartition` / `void:class`
- `void:propertyPartition` / `void:property`
- `void-ext:objectClassPartition` / `void:class`
- `void-ext:datatypePartition` / `void-ext:datatype`
- `void-ext:languagePartition` / `void-ext:language`

For graphs with opaque schema IRIs, `okn_void_schema` adds display fields such as `class_label`, `class_local_name`, `class_label_predicate`, `class_label_status`, and `class_is_opaque`. Use `okn_term_labels` for targeted follow-up label resolution with exact IRIs.

## Recommended workflow for cross-graph analysis

1. `/okn-workbench start <question>`
2. `okn_registry_search(query="...")`
3. `okn_graph_info(graph_name="...")` for each graph
4. `okn_void_schema(...)` to inspect classes/properties/object classes, dataset sizes, resolved schema labels, and label-predicate candidates
5. `okn_term_labels(...)` for opaque class/property/entity IRIs that need display labels
6. `okn_tpf_cardinality(...)` for large predicates
7. `okn_sparql_query(...)` for bounded retrieval; save artifacts
8. `okn_artifact_list(...)` / `okn_artifact_preview(...)` to inspect saved results without dumping full payloads
9. Use `okn_local_join(...)` for simple key joins, or `okn_duckdb_query(...)` for SQL filtering/aggregation over saved artifacts
10. Use local analysis over saved artifacts for larger joins
11. Optionally use federation endpoint with explicit `GRAPH` blocks for small cross-graph joins
12. Write conclusions with artifact paths and query hashes

## Current limitations

- Registry YAML parsing in the extension is intentionally minimal and focused on top-level scalar fields.
- Alias metadata is currently supplemented by a small local alias map until aliases are available in the public registry.
- Named graph URIs are currently inferred as `https://purl.org/okn/frink/kg/<shortname>` unless the registry later provides explicit values.
- `okn_void_schema` is first-pass: it returns top class partitions and top property/object-class partitions by count, resolves common label predicates for schema terms, and suggests entity display predicates, but does not yet support all possible VoID extension facets or persisted schema caches.
- DuckDB/local join support is first-pass: it loads JSON row arrays from artifacts and saves result artifacts, but does not yet maintain a persistent per-run DuckDB database.

## Implementation plan

Detailed next steps are captured in:

```text
docs/okn-direct-workbench-plan.md
```

Near-term priorities:

1. Add batch mode to `okn_tpf_cardinality` for multiple candidate patterns.
2. Add federation query templates for explicit `GRAPH` joins.
3. Add `/okn-workbench report`.
4. Add a local query-template library for SAWGraph + ToxCast.
