---
status: accepted
---

# Explicit Schema Confirmation and Invalidation

Public tags and properties in Logseq DB are written directly into the user's knowledge graph, so silently creating, mutating, or guessing schema changes risks hard-to-clean graph pollution. We enforce a single source of truth with explicit confirmation and explicit invalidation across shared and per-source schemas: no persisted "initialized" boolean, no distinction between fresh initialization, upgrade-added fields, and graph deletions/incompatibilities, and no special-case upgrade migration branches. Whenever any enabled schema item is not ready in the graph, it is marked with `*` and requires manual confirmation or re-initialization on its owning tab.

## Considered Options

- **Silently provision new fields on upgrade, or default them to disabled for existing graphs**: avoids pausing active sources on upgrade, but violates the no-silent-graph-mutation guardrail or introduces divergent defaults between fresh and upgraded graphs.
- **Let "Follow Shared" silently become disabled when a shared tag is disabled, or add upgrade migration branches for prior disabled states**: feels smoother in the moment, but hides broken cross-scope dependencies, adds fragile migration special cases, and breaks the rule that whether a source applies a tag depends solely on that source's own toggle.

## Consequences

- **Unready shared schema (including upgrade-added default-enabled fields)**: pauses all active sources and unregisters `/import`, marks pending items with `*` in the shared `Schema` tab, and resumes active sources once the user confirms and saves.
- **Unready per-source schema (per-source fault isolation)**: disables only the affected source, unregisters its `/import`, and falls back to manual initialization (inactive sources silently show `*`), leaving shared schema and other healthy sources unaffected.
- **Disabling a shared public tag**: removes "Follow Shared" from the corresponding tag slot in every source tab; enabled source slots still pointing to "Follow Shared" become schema-invalid (`*`) and require the user to uncheck or pick a concrete tag before re-initializing, while already-disabled or overridden source slots remain unaffected.
