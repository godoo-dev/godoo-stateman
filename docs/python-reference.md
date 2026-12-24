# Python implementation reference

The Python reference builds on the source retained at `db7b260` on 2026-10-22.
It remains an incomplete prior implementation, useful for design and tests
while standalone TypeScript delivery proceeds. It is not a commitment to publish or finish a parallel
Python product. Existing Python build metadata declares LGPL-3.0-or-later; preserve
its notices. The successor's distribution/license decision is separate.

## Source map

| Area | Source directory | Responsibility |
| --- | --- | --- |
| Schema | `src/godoo_stateman/schema` | Versioned schema, field writability/store metadata and cache |
| DSL | `src/godoo_stateman/dsl` | Desired resources, data references, normalization and graph |
| Live state | `src/godoo_stateman/live` | Managed records and deferred read resolution |
| Identity | `src/godoo_stateman/identity.py` | XML-ID lookup/write helpers |
| Diff and plan | `src/godoo_stateman/diff.py`, `src/godoo_stateman/plan` | Desired/live comparison, ordered actions and rendering |
| Apply | `src/godoo_stateman/apply` | Serialization, remote IDs, execution and partial-progress result |
| CLI | `src/godoo_stateman/cli` | Typer commands and async bridges |

The useful conceptual pipeline is config → normalize → graph → diff → plan →
apply → verify. Identity lives in Odoo `ir.model.data`, not a shared sidecar state
file. Local schema caching is disposable and must not become the identity source.
Capture `store`, relation target, writability and Odoo/schema versions: non-stored
computed fields without inverses cannot become write targets.

<!-- atlas: base/relations-rpc-commands -->

The resource graph spans managed resources, inline children and read-only data
references. Detect cycles before mutation. Global resource-address → remote-ID
resolution must learn each created record before resolving later relations; m2m
writes need Odoo command tuples. Odoo-version-specific fields and archivability
must come from the selected instance, not assumptions copied from a prototype.

## Existing CLI source

| Command | Source-level behavior and boundary |
| --- | --- |
| `plan CONFIG.py` | Evaluates/normalizes, reads schema/live state and renders; exit 0 for no changes, 2 for pending changes, 1 for errors |
| `apply CONFIG.py` | Builds/renders a plan, prompts unless `--auto-approve`, then executes; exits 0 success, 1 pre-execution error, 3 partial failure, 4 first-step failure, 5 declined |
| `import --model MODEL --id ID --module PREFIX --name SLUG` | Explicit XML-ID adoption; validates the record and rejects collisions unless explicitly forced |
| `snapshot CONFIG.py` | Captures schema for fixed `project.project`/`res.partner` models; this is not record export/restore |
| `verify` | Stub, reports not implemented and exits 1 |

The first three use `GODOO_URL`, `GODOO_DB`, `GODOO_USER`, `GODOO_PASSWORD` through
`cli/_connection.py`. `snapshot` still uses `ODOO_URL`, `ODOO_DB` (or
`ODOO_DATABASE`), `ODOO_USER` (or `ODOO_USERNAME`), `ODOO_PASSWORD`. Both use
`ODOO_VERSION` in `N.N` format, default `17.0`. This inconsistency is a prior-source
fact, not a recommended successor interface. Never log connection objects or
passwords. `plan` reads the remote instance; `apply` and `import` mutate it.

<!-- atlas: base/web-document-read-save -->
The executor calls `OdooClient.document_save()` from `godoo-client==0.6.2` once
per create, update or archive. Each `web_save` includes the record's fields and
relation commands. If Odoo rejects a command, that entire save rolls back.
The executor stops, reports the failing step and skips later steps. Earlier
documents may already have committed.

Many-to-many values replace the whole set, including when the list is empty.
Apply rejects a direct field object with a `$commands` key because the client
would interpret it as relation edits. Archive still checks that the model
supports `active`. Delete uses `unlink`.

A save must return one positive record ID matching the target on updates
and archives. XML-ID registration follows a create in a separate RPC. If
registration fails or the save result is uncertain, check the remote record
before retrying to avoid duplicate creates.
The TS contract strengthens ownership/adoption beyond merely finding an XML ID.

These statements come from source inspection. They do not prove the complete
create → no-op → update → drift lifecycle or VAL-01/VAL-02 acceptance; module
operations, cancellation, record snapshot restore and standalone verify remain
incomplete prior-product obligations to reevaluate against the TS contract.

## Working with the reference source

The Python DSL evaluator executes trusted author code. Its restricted builtins
prevent accidental I/O but are not a security sandbox: object-graph traversal can
reach imports and arbitrary I/O. Do not evaluate configurations from untrusted
authors without a separate security boundary.

Python >=3.14 and uv are required. The `godoo-py` libraries resolve from PyPI;
`uv.lock` keeps the versions the reference was written against, and Renovate
proposes updates. To try unreleased `godoo-py` source, install it editable
into the environment with `uv pip install -e PATH`.

```sh
uv sync --locked --group dev
uv run pytest tests/unit/ -m 'not integration'
uv run ruff check src tests
uv run mypy src
```

Integration is explicit: `uv run pytest -m integration` starts Docker/Odoo, and the
prior Python CI matrix selected Odoo 17.0/18.0/19.0. Active CI now checks the
TypeScript source, installed package and disposable Odoo18 delivery. Python
publication and automatic documentation deployment are retired. Neither the old matrix nor historical Python check
output establishes current TS compatibility. Do not run live/business
instances to verify a documentation edit.
