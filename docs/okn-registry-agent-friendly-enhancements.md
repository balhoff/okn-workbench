# Agent-friendly enhancements for the OKN registry

## Purpose

Make the public Proto-OKN Fabric directly discoverable and usable by agents without requiring a specialized MCP layer for core access. The MCP server can remain a helpful convenience wrapper, but agents should be able to reconstruct the same access plan from public registry metadata, the `okn-void` graph, SPARQL endpoints, the unified federation endpoint, and Triple Pattern Fragments (TPF) endpoints.

This document captures registry enhancements that would make Proto-OKN more self-describing for agents, reproducible workflows, and local analysis tools.

## Design goals

1. **Public-first discoverability** — an agent should be able to start from `kgs.yaml` and discover how to query each KG.
2. **MCP-optional architecture** — MCP should be a façade/planner generated from registry + `okn-void`, not the only place where agent-critical knowledge lives.
3. **Traceable access** — every graph, schema summary, endpoint, query template, and join recommendation should point back to public source metadata.
4. **Cross-graph readiness** — the registry should explicitly tell agents when to use per-KG endpoints, the unified federation endpoint, or client-side joins.
5. **Bounded agent behavior** — include query-size, timeout, result-limit, and cost/cardinality hints so agents avoid destructive or huge exploratory queries.
6. **Incremental adoption** — fields should be optional and can be added graph-by-graph.

## Current public surfaces

Known public inputs:

- KG registry YAML:
  - `https://raw.githubusercontent.com/frink-okn/okn-registry/refs/heads/main/docs/registry/kgs.yaml`
- Per-KG SPARQL endpoints:
  - listed under `sparql` in `kgs.yaml`
- Per-KG TPF endpoints:
  - listed under `tpf` in `kgs.yaml`
- Unified triplestore / federation endpoint:
  - `https://frink.apps.renci.org/federation/sparql`
- VoID/schema-like statistics graph:
  - `okn-void`
  - registry entry: `shortname: okn-void`
  - endpoint currently listed as `https://apps.okn.us/okn-void/sparql`

## Recommended registry additions

### 1. Stable graph identity and endpoint metadata

Current `kgs.yaml` already has `shortname`, `title`, `description`, `sparql`, and `tpf`. Agents would benefit from explicit graph identity and access metadata.

Suggested fields:

```yaml
shortname: sawgraph
title: Safe Agricultural Products and Water Graph
named_graph_uri: https://purl.org/okn/frink/kg/sawgraph
sparql: https://apps.okn.us/sawgraph/sparql
tpf: https://apps.okn.us/ldf/sawgraph
included_in_federation: true
federation:
  endpoint: https://frink.apps.renci.org/federation/sparql
  named_graph_uri: https://purl.org/okn/frink/kg/sawgraph
  access_pattern: "Use GRAPH <named_graph_uri> { ... } or FROM <named_graph_uri> when querying the unified endpoint."
```

Why this helps:

- Agents do not have to infer named graph URIs.
- Cross-graph queries can be planned directly against the federation endpoint.
- Trace reports can cite exact graph URIs and endpoints.

### 2. Aliases and lexical cues

Routing works much better if explicit aliases are available.

Suggested fields:

```yaml
aliases:
  - SAWGraph
  - Safe Agricultural Products and Water Graph
  - PFAS KG
  - contaminant observations
agent_keywords:
  - PFAS
  - contaminant measurement
  - drinking water
  - groundwater
  - food safety
  - Water Quality Portal
```

For ToxCast:

```yaml
aliases:
  - ToxCast
  - EPA ToxCast
  - invitrodb
  - high-throughput screening
  - HTS
agent_keywords:
  - hitcall
  - assay endpoint
  - bioassay
  - DSSTox
  - DTXSID
```

Why this helps:

- If a user says “ToxCast”, the graph `biobricks-toxcast` should be pinned or heavily boosted.
- If a user says “SAWGraph”, the graph `sawgraph` should be pinned or heavily boosted.
- Keyword-only routing becomes less brittle.

### 3. Domain tags and task tags

Existing domain descriptions are useful, but agents benefit from controlled tags that separate domain from tasks.

Suggested fields:

```yaml
domain_tags:
  - environment
  - water_quality
  - PFAS
  - food_safety
task_tags:
  - contaminant_detection
  - exposure_context
  - geospatial_filtering
  - environmental_measurement
  - cross_graph_join_source
```

For ToxCast:

```yaml
domain_tags:
  - toxicology
  - chemistry
  - PFAS
task_tags:
  - bioactivity_screening
  - assay_hitcalls
  - chemical_identifier_lookup
  - cross_graph_join_target
```

Why this helps:

- Domain tags help choose KGs.
- Task tags help choose query templates and access patterns.

### 4. Identifier namespaces, URI patterns, and extraction recipes

This is one of the highest-value additions for cross-graph agents.

Suggested fields:

```yaml
identifiers:
  - namespace: DTXSID
    role: primary_chemical_identifier
    uri_patterns:
      - pattern: "http://w3id.org/DSSTox/v1/(DTXSID[0-9]+)"
        example: "http://w3id.org/DSSTox/v1/DTXSID3031864"
    extraction:
      regex: "(DTXSID[0-9]+)"
      sparql_expression: "REPLACE(STR(?substance), '^.*(DTXSID[0-9]+).*$','$1')"
    notes: "PFAS substances in SAWGraph often use DSSTox URIs."

  - namespace: CAS
    role: chemical_identifier
    predicates:
      - http://w3id.org/coso/v1/contaminoso#casNumber
    normalization:
      trim: true
      case: as_is
```

For ToxCast:

```yaml
identifiers:
  - namespace: DTXSID
    role: primary_chemical_identifier
    uri_patterns:
      - pattern: "/dsstox_substance_id/(DTXSID[0-9]+)/Chemical_Entity$"
        example: "http://example.com/toxcast/invitrodb.parquet/dsstox_substance_id/DTXSID3031864/Chemical_Entity"
    extraction:
      regex: "/dsstox_substance_id/(DTXSID[0-9]+)/"

  - namespace: CAS
    role: chemical_identifier
    predicates:
      - http://edamontology.org/has_identifier
    uri_patterns:
      - pattern: "http://identifiers.org/cas/(.+)"
```

Why this helps:

- Agents can join by identifiers without manually probing URI structures.
- Join strategies can be generated from public metadata.
- Trace systems can record identifier normalization explicitly.

### 5. Cross-graph join hints

Some join knowledge is graph-pair-specific and should be discoverable.

Suggested fields at either graph level or separate registry file:

```yaml
join_hints:
  - target_graph: biobricks-toxcast
    identifiers:
      - namespace: DTXSID
        confidence: high
        method: uri_regex
        source_pattern: "http://w3id.org/DSSTox/v1/(DTXSID[0-9]+)"
        target_pattern: "/dsstox_substance_id/(DTXSID[0-9]+)/"
        notes: "Preferred join for SAWGraph PFAS substances to ToxCast chemical entities."
      - namespace: CAS
        confidence: medium
        method: identifier_property
        notes: "CAS exists in both graphs but coverage and representation may vary."
```

Why this helps:

- Agents can prefer practical joins over theoretically shared namespaces.
- The MCP `get_join_strategy` equivalent could be generated from registry metadata.

### 6. Query templates / query motifs

VoID tells agents what exists; query motifs tell agents how to query it safely.

Suggested fields:

```yaml
query_templates:
  - id: sawgraph-pfas-observations-by-dtxsid
    title: PFAS observations by DSSTox substance
    intent: "Count SAWGraph contaminant observations for DSSTox substances."
    parameters:
      - name: limit
        default: 100
    expected_columns:
      - dtxsid
      - substance
      - label
      - observations
    sparql: |
      PREFIX coso: <http://w3id.org/coso/v1/contaminoso#>
      PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
      SELECT ?substance ?label (COUNT(?obs) AS ?observations)
      WHERE {
        ?obs coso:ofSubstance ?substance .
        FILTER(STRSTARTS(STR(?substance), "http://w3id.org/DSSTox/v1/DTXSID"))
        OPTIONAL { ?substance rdfs:label ?label }
      }
      GROUP BY ?substance ?label
      ORDER BY DESC(?observations)
      LIMIT 100
```

For ToxCast:

```yaml
query_templates:
  - id: toxcast-hitcalls-by-dtxsid
    title: ToxCast invitrodb hitcalls by DSSTox substance
    intent: "Retrieve assay hitcall evidence for one or more DSSTox chemicals."
    parameters:
      - name: dtxsid_values
        type: list
        example: ["DTXSID3031864", "DTXSID8031865"]
    expected_columns:
      - dtxsid
      - chemical_label
      - aeid
      - assay_label
      - hitcall
    sparql: |
      PREFIX biolink: <https://w3id.org/biolink/vocab/>
      PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
      PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
      SELECT ?dtxsid ?label ?aeid ?hit
      WHERE {
        VALUES ?dtxsid { "DTXSID3031864" }
        ?chemical a biolink:ChemicalEntity ; rdfs:label ?label .
        FILTER(STRSTARTS(STR(?chemical), "http://example.com/toxcast/invitrodb.parquet/dsstox_substance_id/"))
        FILTER(CONTAINS(STR(?chemical), CONCAT("/", ?dtxsid, "/Chemical_Entity")))
        ?chemical <http://purl.obolibrary.org/obo/RO_0000056> ?measure_group .
        ?measure_group <http://purl.obolibrary.org/obo/OBI_0000299> ?output .
        ?output rdfs:label "hitcall" ; <http://semanticscience.org/resource/SIO_000300> ?hit .
        BIND(STRAFTER(STR(?measure_group), "/aeid/") AS ?after_aeid)
        BIND(STRBEFORE(?after_aeid, "/Measure_Group") AS ?aeid)
      }
      LIMIT 100
```

Why this helps:

- Agents write fewer bad exploratory queries.
- Query shape is discoverable without relying on a hidden MCP implementation.
- Templates can be tested and versioned with the registry.

### 7. Default prefixes

Agents waste time discovering prefixes. Add defaults per graph.

```yaml
default_prefixes:
  rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#"
  rdfs: "http://www.w3.org/2000/01/rdf-schema#"
  coso: "http://w3id.org/coso/v1/contaminoso#"
  sosa: "http://www.w3.org/ns/sosa/"
```

Why this helps:

- Less malformed SPARQL.
- Easier template generation.

### 8. Safe query guidelines and limits

Agents need explicit performance guidance.

Suggested fields:

```yaml
agent_query_guidance:
  default_limit: 100
  exploratory_limit: 20
  max_recommended_limit: 10000
  require_order_by_with_limit: true
  prefer_aggregates_for_large_classes: true
  avoid_patterns:
    - pattern: "?s ?p ?o"
      reason: "Full graph scan; use only with LIMIT <= 10 for smoke tests."
    - pattern: "many OPTIONAL joins over high-cardinality observation/result triples"
      reason: "Can trigger large materializations; query in stages."
  recommended_first_queries:
    - template_id: sawgraph-pfas-observations-by-dtxsid
```

Why this helps:

- Prevents agents from issuing huge graph scans.
- Captures practical query advice near the graph metadata.

### 9. TPF cardinality discovery metadata

Since each KG has a TPF endpoint, expose how agents can use it for cardinality estimates before querying.

Suggested fields:

```yaml
tpf:
  endpoint: https://apps.okn.us/ldf/sawgraph
  supports_cardinality: true
  cardinality_usage:
    description: "Use TPF metadata to estimate cardinality for triple patterns before issuing broad SPARQL queries."
    pattern_parameters:
      - subject
      - predicate
      - object
    examples:
      - description: "Estimate number of contaminant observations with substances."
        subject: null
        predicate: "http://w3id.org/coso/v1/contaminoso#ofSubstance"
        object: null
```

If the TPF cardinality is exposed in a standard RDF/Hydra shape, document that expected shape explicitly.

Why this helps:

- Agents can ask “how big is this triple pattern?” before expensive joins.
- Query planners can select safer access paths.

### 10. `okn-void` schema/stats pointers

Each KG entry should tell agents how to find its stats in `okn-void`.

Suggested fields:

```yaml
void:
  graph: okn-void
  endpoint: https://apps.okn.us/okn-void/sparql
  dataset_uri: https://purl.org/okn/frink/kg/sawgraph
  stats_available:
    - class_counts
    - predicate_counts
    - property_partitions
    - object_class_partitions
  example_queries:
    class_counts: |
      PREFIX void: <http://rdfs.org/ns/void#>
      SELECT ?class ?triples
      WHERE {
        ?dataset void:classPartition ?partition .
        ?partition void:class ?class ; void:triples ?triples .
      }
```

Why this helps:

- Agents can discover schema-like stats without hardcoded MCP functions.
- Registry can be the entry point to the stats graph.

### 11. Endpoint health and freshness metadata

Agents need to decide when to retry, fallback, or use a different access mode.

Suggested fields:

```yaml
health:
  status_endpoint: https://apps.okn.us/sawgraph/health
  sparql_smoke_test: "SELECT * WHERE { ?s ?p ?o } LIMIT 1"
  last_checked: null
freshness:
  last_registry_update: null
  data_version: null
  source_modified: null
```

Why this helps:

- Agents and trace tools can record endpoint status.
- Failures become easier to interpret.

### 12. Access mode recommendations

Some tasks are better on per-KG endpoints; others on federation or local joins.

Suggested fields:

```yaml
access_modes:
  per_graph_sparql:
    endpoint: https://apps.okn.us/sawgraph/sparql
    recommended_for:
      - graph_local_exploration
      - bounded_result_retrieval
  federation_sparql:
    endpoint: https://frink.apps.renci.org/federation/sparql
    named_graph_uri: https://purl.org/okn/frink/kg/sawgraph
    recommended_for:
      - cross_graph_filtering
      - cross_graph_joins_when_both_graphs_in_federation
    cautions:
      - "Use named GRAPH blocks to avoid accidental global scans."
  client_side_join:
    recommended_for:
      - large_intermediate_results
      - traceable_reproducible_analysis
      - local DuckDB/Python workflows
  tpf:
    recommended_for:
      - triple_pattern_cardinality_estimation
      - lightweight linked-data traversal
```

Why this helps:

- Agents can choose the right access path for the task.
- Federation endpoint can be used intentionally rather than discovered accidentally.

## Suggested separate registry files

To keep `kgs.yaml` readable, some agent-oriented metadata could live in sidecar files.

Possible structure:

```text
docs/registry/
  kgs.yaml
  agent/
    aliases.yaml
    identifiers.yaml
    join-hints.yaml
    query-templates/
      sawgraph.yaml
      biobricks-toxcast.yaml
    access-modes.yaml
```

The primary registry can link sidecars:

```yaml
agent_metadata:
  aliases: agent/aliases.yaml#sawgraph
  identifiers: agent/identifiers.yaml#sawgraph
  query_templates: agent/query-templates/sawgraph.yaml
```

## Machine-readable examples

### Minimal agent block

```yaml
agent:
  aliases: ["SAWGraph", "PFAS KG"]
  keywords: ["PFAS", "contaminant", "groundwater", "food safety"]
  named_graph_uri: https://purl.org/okn/frink/kg/sawgraph
  federation_endpoint: https://frink.apps.renci.org/federation/sparql
  included_in_federation: true
  identifiers:
    - namespace: DTXSID
      regex: "(DTXSID[0-9]+)"
      uri_patterns:
        - "http://w3id.org/DSSTox/v1/(DTXSID[0-9]+)"
  safe_query:
    default_limit: 100
    require_order_by_with_limit: true
  void:
    endpoint: https://apps.okn.us/okn-void/sparql
    dataset_uri: https://purl.org/okn/frink/kg/sawgraph
```

### Cross-graph join hint block

```yaml
joins:
  - graph_a: sawgraph
    graph_b: biobricks-toxcast
    strategies:
      - identifier: DTXSID
        rank: 1
        confidence: high
        method: uri_regex
        graph_a_regex: "http://w3id.org/DSSTox/v1/(DTXSID[0-9]+)"
        graph_b_regex: "/dsstox_substance_id/(DTXSID[0-9]+)/"
        recommended_access: client_side_join
      - identifier: CAS
        rank: 2
        confidence: medium
        method: identifier_property_or_uri
        recommended_access: client_side_join
```

## Implications for MCP, skills, and pi extensions

### MCP

If the registry includes the fields above, the MCP server can become a thin generated façade:

- `list_graphs` from `kgs.yaml`
- `route_query` from aliases/tags/keywords/templates
- `get_schema` from `okn-void`
- `get_join_strategy` from registry join hints + identifier metadata
- `get_query_template` from registry query templates
- `query` as a convenience executor, not the only access path

This reduces frustration with MCP as a hidden layer and makes failures easier to bypass.

### Skills

A Proto-OKN skill should teach agents the public fallback workflow:

1. Fetch `kgs.yaml`.
2. Resolve graph shortnames, titles, aliases, and keywords.
3. Use per-KG `sparql`, `tpf`, `named_graph_uri`, and federation metadata.
4. Query `okn-void` for class/predicate stats.
5. Use query templates when available.
6. Use TPF cardinality before broad joins.
7. Prefer federation SPARQL for small cross-graph joins when both KGs are included.
8. Prefer local artifact-based joins for traceable analyses or large intermediate results.

### pi extension

A pi extension should consume registry metadata directly and provide:

- trace capture
- direct SPARQL querying
- optional federation querying
- TPF cardinality checks
- local DuckDB/Python joins
- manifests, reports, reruns, and diffs

The extension should not need MCP for core operations, though it can use MCP planning tools when available.

## Implementation phases

### Phase 1: Low-friction metadata

- Add `aliases` for each graph.
- Add `named_graph_uri` explicitly to `kgs.yaml`.
- Add `included_in_federation` and federation endpoint metadata.
- Add `domain_tags` and/or `task_tags` where missing.

### Phase 2: Identifier metadata

- Add `identifiers` blocks for high-value joins:
  - DTXSID
  - CAS
  - InChIKey
  - Ensembl
  - NCBI Gene
  - GeneSymbol
  - MONDO
  - FIPS
  - NAICS
  - S2Cell
- Include URI regexes and property predicates.

### Phase 3: Query templates

- Add 2–5 tested query templates for each high-priority graph.
- Include expected columns, parameters, safe limits, and notes.
- Start with cross-graph use cases like PFAS, genes/diseases, geospatial joins, and software vulnerabilities.

### Phase 4: `okn-void` integration

- Add pointers from registry entries to their `okn-void` dataset URIs.
- Publish example `okn-void` queries for class counts, predicate counts, and property partitions.
- Consider generating compact schema JSON snapshots from `okn-void` for fast agent use.

### Phase 5: TPF cardinality guidance

- Document TPF cardinality response shape.
- Add examples for common high-cardinality predicates.
- Encourage agents to estimate cardinality before broad joins.

### Phase 6: Validation and tests

- Add CI validation for agent metadata.
- Test that every query template parses and returns bounded results.
- Test that join hints have valid graph references and identifier patterns.
- Optionally generate MCP registry JSON and static docs from the same source.

## Open questions

1. Should agent metadata live directly in `kgs.yaml` or sidecar files?
2. What is the canonical named graph URI for every KG in the federation endpoint?
3. Are all registry KGs included in `https://frink.apps.renci.org/federation/sparql`, or only a subset?
4. What is the standard TPF cardinality response format exposed by the current TPF endpoints?
5. Should query templates be curated manually, generated from examples, or both?
6. Should `okn-void` expose query motifs in addition to VoID-style stats, or should motifs live only in the registry?

## Key takeaway

The registry can become the agent-facing contract for the Proto-OKN Fabric. If it exposes aliases, identifiers, query templates, federation membership, TPF cardinality guidance, and `okn-void` pointers, then MCP servers, skills, pi extensions, and other clients can all share the same public source of truth.
