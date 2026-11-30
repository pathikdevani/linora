# 0305. The API writes the seq-0 empty snapshot of every new page

Status: Accepted (2026-11-27). Narrow exception to the table ownership in [0021](0021-service-topology.md) (compactor owns `page_snapshots`).

## Context
api.md requires file creation to insert an empty canonical snapshot. If a page could exist without a snapshot, the realtime index load, doc workers, the compactor and the snapshot route would each need a "no snapshot" special case.

## Decision
- **At creation:** in the transaction that creates a page (createFile's first page, and createPage), the API inserts:
  - a `page_snapshots` row: seq 0, format 1, codec gzip, `DOC_RULES_VERSION`, node_count 1, sizes, sha256 content hash, `blob_key` NULL;
  - two `page_snapshot_chunks` rows: the gzip snapshot (part 0) and the structure section (part 1), about 40 bytes each.

  The bytes come from `@linorahq/doc/empty` (`emptyPageSnapshot()`, `emptyPageStructure()`), computed and gzipped once at startup.
- **Ownership:** the API never writes any other snapshot row. Seq > 0 belongs to the compactor.

## Alternatives
- **Lazy empty snapshot** (readers treat "no row" as empty): saves about 200 bytes per page, but every reader needs the special case.
- **Writing the empty snapshot to the blob store:** an extra dependency for tiny constant data.

## Consequences
Every live page always has a loadable snapshot, byte-identical to `createDoc().encodeSnapshot()` of an empty page (WP-A tests that equality).
