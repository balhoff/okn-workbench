---
name: okn-direct
description: Directly explore, query, and analyze Proto-OKN public registry, SPARQL, federation, okn-void, and TPF endpoints without using the Proto-OKN MCP server. Use for OKN graph discovery, schema exploration, cross-graph querying, cardinality checks, local joins, and reproducible traceable analysis.
---

# OKN Direct Exploration Skill

Use this skill when the user wants to work with Proto-OKN data directly from public Fabric services rather than through the MCP server.

## Public sources

- Registry YAML: `https://raw.githubusercontent.com/frink-okn/okn-registry/refs/heads/main/docs/registry/kgs.yaml`
- Unified federation SPARQL endpoint: `https://frink.apps.renci.org/federation/sparql`
- OKN VoID graph endpoint: `https://apps.okn.us/okn-void/sparql`
- Per-KG SPARQL and TPF endpoints are listed in `kgs.yaml`.

## Preferred pi tools

If available, use these project tools:

1. `okn_registry_search` — find relevant graphs from `kgs.yaml`.
2. `okn_graph_info` — get SPARQL, TPF, named graph URI, and federation metadata.
3. `okn_void_schema` — query `okn-void` for dataset, class partition, property partition, object-class/datatype/language partition statistics; use its class/property/object-class display labels and label-predicate hints when IRIs are opaque.
4. `okn_term_labels` — resolve human-readable labels for known opaque class, property, or entity IRIs using bounded `VALUES` queries.
5. `okn_tpf_cardinality` — estimate triple-pattern size before broad joins; this should return parsed `hydra:totalItems` / `void:triples` metadata only, not raw TPF RDF/HTML.
6. `okn_sparql_query` — execute direct SPARQL against per-KG, federation, or custom endpoints. This saves full artifacts locally.
7. `okn_artifact_list` — list saved run artifacts compactly before re-running work.
8. `okn_artifact_preview` — inspect saved artifacts without dumping full raw payloads into context.
9. `okn_local_join` — join two saved artifact row arrays by explicit keys.
10. `okn_duckdb_query` — run local DuckDB SQL over saved artifact row arrays for joins, aggregation, filtering, and summaries.

Do not use Proto-OKN MCP tools unless the user explicitly asks for MCP comparison.

## Workflow

For a normal direct OKN analysis:

1. Start a local run if useful: `/okn-workbench start <question>`.
2. Search the registry for graph candidates.
3. Fetch graph info for chosen graphs.
4. Use `okn_void_schema` to discover high-value classes, predicates, object classes, dataset sizes, resolved class/property labels, and likely label predicates before writing exploratory SPARQL.
5. If schema terms remain opaque, use `okn_term_labels` with the exact class/property/entity IRIs; never use broad text scans as the first attempt.
6. Use TPF cardinality checks for broad triple patterns, especially high-cardinality observation/result/association patterns.
7. Query per-KG endpoints for graph-local exploration.
8. Use the federation endpoint for small cross-graph SPARQL joins when all involved graphs are present in the unified triplestore.
9. Use `okn_artifact_list` / `okn_artifact_preview` before re-running queries; reuse saved artifacts when possible.
10. Prefer `okn_local_join` for simple key joins and `okn_duckdb_query` for local SQL joins/aggregation over saved artifacts.
11. Prefer local joins over saved artifacts for larger or trace-sensitive analyses.
12. Report graph names, endpoints, named graph URIs, exact query hashes/artifact paths, row counts, and join keys.

## Query safety

- Use `LIMIT` for exploratory queries.
- Use `ORDER BY` with `LIMIT` when the user asks for top examples.
- Avoid unbounded `?s ?p ?o` scans except `LIMIT 1-10` smoke tests.
- Avoid many optional joins over high-cardinality patterns. Query in stages.
- Use TPF cardinality before expensive joins.
- Save artifacts for evidence used in final answers.
- Prefer artifact previews over re-querying when the needed result is already saved.
- Prefer local artifact joins over broad federation joins when intermediate patterns are large or traceability matters.
- Preserve IRIs as join identifiers, but attach resolved labels for display; labels can be non-unique, blank, mutable, language-tagged, or graph-specific.

## Federation guidance

Use the federation endpoint when a query genuinely needs data from more than one KG and the result should be filtered server-side.

Use explicit named graph URIs. Prefer `GRAPH <...> { ... }` blocks for cross-graph queries. Use `FROM <...>` for simpler single-graph queries if needed.

Example shape:

```sparql
SELECT ?x ?y WHERE {
  GRAPH <https://purl.org/okn/frink/kg/sawgraph> {
    ?obs <http://w3id.org/coso/v1/contaminoso#ofSubstance> ?substance .
  }
  GRAPH <https://purl.org/okn/frink/kg/biobricks-toxcast> {
    ?chemical a <https://w3id.org/biolink/vocab/ChemicalEntity> .
  }
}
LIMIT 100
```

## TPF cardinality guidance

Use TPF cardinality when uncertain how large a triple pattern is.

Example predicate-only estimate:

```text
okn_tpf_cardinality(graph_name="sawgraph", predicate="http://w3id.org/coso/v1/contaminoso#ofSubstance")
```

Use the resulting `hydra:totalItems` / `void:triples` as a planning signal. The tool should content-negotiate RDF, parse only the cardinality metadata, save a compact artifact, and keep raw RDF/HTML out of the model context.

For object filters:

- Use `object` for IRI objects, e.g. `object="http://w3id.org/DSSTox/v1/DTXSID3031864"`.
- Use `object_literal` for literal objects, e.g. `object_literal="hitcall"`; the tool will quote/escape the literal for the TPF endpoint.
- Use `object_datatype` or `object_language` with `object_literal` only when exact typed/language-tagged literal matching is needed.

If the tool is unavailable and a manual TPF request is necessary, request `Accept: text/turtle` or `application/ld+json`, extract only `hydra:totalItems` / `void:triples` / `hydra:itemsPerPage`, and summarize those numbers. Do not paste raw TPF responses into the conversation.

## Reporting

Final answers should include:

- KGs used
- public endpoints used
- join keys and normalization method
- exact artifacts or query hashes
- important row counts
- caveats about screening evidence vs. causal/risk conclusions
