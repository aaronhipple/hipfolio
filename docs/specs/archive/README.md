# Archived specs

Completed implementation plans and superseded investigations live here as historical records. Spec IDs remain stable so active specs can still cite them. An archived implementation does not imply physical-device qualification. Deferred work is not closed and stays in the [spec index](../README.md).

| # | Spec | Closure |
| :--- | :--- | :--- |
| 01 | [Book-scan superseded hashes](./01-book-scan-superseded-hashes.md) | Scoped scan history and stale re-import protection shipped and regression-tested. |
| 02 | [Placeholder navigation](./02-placeholder-navigation.md) | Item-ordered Stage turns shipped and regression-tested. |
| 03 | [Synthetic E2E fixtures and CI](./03-synthetic-e2e-fixtures-ci.md) | Implemented and verified locally on desktop Chromium and both iPad WebKit projects. |
| 08 | [Live setlist tracking](./08-live-setlist-tracking.md) | Won't do. Stage jumps and backtracking, plus saved reordering and start-from-row in the editor, cover the intended workflow without played markers or a Stage draft order. |
| 11 | [Setlist curation](./11-setlist-curation.md) | Reader add and exact-edition editor preview shipped; verified in unit tests and desktop Chromium and iPad WebKit browser tests. |
| 12 | [Cross-platform transfer reliability](./12-cross-platform-transfer-reliability.md) · [legacy restore audit](./12-restore-audit-handoff.md) | Closed after maintainer iPad testing without a full matrix sign-off. Revisit on a reported issue. The legacy audit is superseded for normal ZIP restore, not proof that the rollback writer has the same safeguards. |
| 14 | [Resumable restore implementation](./14-restore-implementation-plan.md) · [architecture investigation](./14-resumable-gigbundle-restore.md) | Default ZIP restore shipped under revised host cutover criteria. Keep the [evidence and rollback runbook](../../qa/resumable-restore-qualification.md) for future investigations. |
