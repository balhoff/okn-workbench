# OKN Trace pi extension

Phase 1 passive trace recorder for Proto-OKN work in pi.

## Commands

```text
/okn-trace start [question]   Start a passive trace run
/okn-trace status             Show current trace status
/okn-trace stop               Stop current run and generate report
/okn-trace report [run-id]    Generate/show report for current or named run
/okn-trace list               List trace runs
/okn-trace help               Show command help
```

The extension also auto-starts a run when it sees OKN MCP activity and no run is active.

## Output layout

Trace artifacts are written to:

```text
.pi/okn-traces/<run-id>/
  manifest.json
  steps.jsonl
  report.md
  artifacts/
    <step-id>-input.json
    <step-id>-result.json
```

`manifest.json` and `report.md` are intended for human inspection. `steps.jsonl` is an append-only event log for debugging/audit. Raw inputs and outputs are stored under `artifacts/` and referenced by hash from the manifest.

## Loading

Because this extension is project-local under `.pi/extensions/`, pi should auto-discover it. Run `/reload` in pi if the session is already open.
