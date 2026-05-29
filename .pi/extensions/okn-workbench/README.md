# OKN Workbench pi extension

Direct public-endpoint OKN exploration tools for pi. This extension intentionally avoids the Proto-OKN MCP server.

It uses:

- registry YAML: <https://raw.githubusercontent.com/frink-okn/okn-registry/refs/heads/main/docs/registry/kgs.yaml>
- per-KG SPARQL endpoints from the registry
- unified federation endpoint: <https://frink.apps.renci.org/federation/sparql>
- per-KG Triple Pattern Fragments endpoints from the registry

## Commands

```text
/okn-workbench start [question]   Start a direct OKN workbench run
/okn-workbench status             Show current run and artifact path
/okn-workbench list               List local workbench runs
```

## Tools

- `okn_registry_search` — search `kgs.yaml` directly
- `okn_graph_info` — show graph endpoint metadata
- `okn_void_schema` — query `okn-void` for dataset, class partition, property partition, object-class/datatype/language partition statistics; also resolves class/property/object-class display labels and suggests likely entity label predicates
- `okn_term_labels` — resolve human-readable labels for known opaque class, property, or entity IRIs using bounded `VALUES` queries
- `okn_artifact_list` — list artifacts in the current or selected run without loading full payloads
- `okn_artifact_preview` — preview a saved artifact compactly, with type-aware summaries for SPARQL results, TPF cardinalities, graph info, registry searches, and local joins
- `okn_duckdb_query` — load saved artifact row arrays as DuckDB tables and run local SQL analysis; saves result artifacts
- `okn_local_join` — join two saved artifact row arrays by explicit keys; saves a local join artifact
- `okn_sparql_query` — query per-KG, federation, or custom SPARQL endpoints directly; saves full artifacts
- `okn_tpf_cardinality` — estimate triple-pattern cardinality using public TPF endpoints; content-negotiates RDF and returns only parsed metadata (`hydra:totalItems`, `void:triples`, `hydra:itemsPerPage`, links, size class), not raw RDF/HTML. Use `object_literal` for literal-object patterns such as `rdfs:label "hitcall"`; use `object` for IRI objects.

### Artifact examples

```text
okn_artifact_list()
okn_artifact_list(type="sparql_result", limit=10)
okn_artifact_preview(artifact_id="035-groundwater-pfas-sawgraph-toxcast-join-summary", max_rows=5)
okn_artifact_preview(artifact_id="032-groundwater-pfas-dtxsid-observation-counts", columns=["dtxsid", "label", "groundwaterObservations"])
okn_void_schema(graph_name="sawgraph", class_limit=10, property_limit_per_class=8, object_class_limit_per_property=5)
okn_term_labels(graph_name="securechainkg", terms=["https://w3id.org/secure-chain/SoftwareVersion", "https://w3id.org/secure-chain/Vulnerability"])
okn_local_join(left_artifact_id="032", right_artifact_id="033", left_key="dtxsid", right_key="dtxsid")
okn_duckdb_query(
  tables=[
    {artifact_id="032", table_name="gw"},
    {artifact_id="033", table_name="tox"}
  ],
  sql="SELECT gw.dtxsid, gw.label, gw.groundwaterObservations, tox.positiveHitcalls FROM gw JOIN tox USING (dtxsid) ORDER BY CAST(tox.positiveHitcalls AS INTEGER) DESC"
)
```

## Output layout

```text
.pi/okn-workbench/runs/<run-id>/
  manifest.json
  artifacts/
    001-registry-search-....json
    002-sparql-....json
```

The tool response sent back to the model is capped, but the full SPARQL JSON result and normalized rows are saved in artifacts. Use `okn_artifact_list` and `okn_artifact_preview` to inspect saved results without re-running queries or dumping raw payloads into context. TPF cardinality artifacts are intentionally compact and do not store raw TPF pages by default.

## Loading

This is a project-local extension. Run `/reload` in pi if the session is already open.
