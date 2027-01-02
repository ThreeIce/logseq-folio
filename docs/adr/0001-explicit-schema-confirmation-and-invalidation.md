---
status: accepted
---

# Explicit Schema Confirmation and Invalidation

Public tags and properties in Logseq DB are written directly into the user's knowledge graph, so silently creating, mutating, or guessing schema changes risks hard-to-clean graph pollution and unintended config rewrites. We enforce a single source of truth with explicit confirmation and explicit invalidation across shared and per-source schemas: no separate persisted "initialized" boolean, and persisted JSON writes only the slots of scopes the user has explicitly confirmed.

We distinguish two orthogonal non-ready conditions per scope, which can occur independently or simultaneously:

- **Unconfigured (needs initialization)**: the config page does not exist, or the persisted JSON omits one or more schema slots owned by that scope (including newly introduced fields after an upgrade such as `folioSources` or `sourceTags`). Unconfigured slots are marked with `*` and never produce validation error alerts.
- **Invalidated (configured but broken)**: a slot present and enabled in persisted JSON is missing in the graph, has an incompatible type/cardinality, or references a disabled shared tag. Invalidated slots are marked with `*` and reported in the validation error alert.

Whenever a scope is not ready—whether unconfigured, invalidated, or both—its primary action is unified as `Initialize Schema` (`初始化 Schema`), and nothing is written to the graph or persisted JSON until the user explicitly confirms.

## Considered Options

- **Silently provision new fields on upgrade, or default them to disabled / silently backfill JSON**: avoids pausing active sources on upgrade, but violates the no-silent-graph-mutation and no-silent-config-mutation guardrails or introduces divergent defaults between fresh and upgraded graphs.
- **Treat upgrade-added missing JSON keys identically to deleted graph items (single `invalid_config` error state)**: avoids tracking absent JSON keys, but misleads users on upgrade with red "property does not exist" errors for fields they never configured and forces shared schema to show `Save Schema` instead of `Initialize Schema`.
- **Let "Follow Shared" silently become disabled when a shared tag is disabled, or add upgrade migration branches for prior disabled states**: feels smoother in the moment, but hides broken cross-scope dependencies, adds fragile migration special cases, and breaks the rule that whether a source applies a tag depends solely on that source's own toggle.

## Consequences

- **Scoped JSON persistence**: initializing shared schema writes only shared tag and property slots; per-source tag and property slots are omitted from JSON until each source is explicitly initialized.
- **Unready shared schema**: pauses all active sources and unregisters `/import`. Purely unconfigured shared schemas (fresh graphs or upgrade-added fields with healthy existing items) enter `uninitialized` without error alerts; configured-but-broken items enter `invalid_config` reporting only those broken items (never mixing unconfigured items into the error list). Both states present `Initialize Schema` and resume ready sources once confirmed.
- **Unready per-source schema (per-source fault isolation)**: pauses/disables only the affected source, unregisters its `/import`, marks pending or broken slots with `*`, and presents `Initialize Schema`. Purely unconfigured sources (fresh or upgrade-added `sourceTags`) show no error alert; broken configured slots show only their own errors, leaving shared schema and other healthy sources unaffected.
- **Disabling a shared public tag**: removes "Follow Shared" from the corresponding tag slot in every source tab; enabled source slots still pointing to "Follow Shared" become schema-invalid (`*`) and require the user to uncheck or pick a concrete tag before re-initializing, while already-disabled or overridden source slots remain unaffected.
