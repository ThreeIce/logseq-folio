import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import { extractPropEnablement, type GraphSharedConfigV2 } from '../config/graph-config';
import { validateAndResolveConfig } from '../config/validator';
import { redactText } from '../dev/redact';
import { parseAnchorKey } from '../domain/anchors';
import { getEnabledPropSpecs } from '../domain/schema-specs';
import type {
  GraphSnapshot,
  PropValueType,
  ResolvedBindings,
  SourceId,
  UserFacingError,
} from '../domain/types';
import {
  redactDescriptor,
  redactWarning,
  type ErrorDescriptor,
  type SyncWarning,
  type UnsupportedGraphReason,
} from '../i18n/descriptors';
import { JournalDateResolver } from '../logseq/codecs';
import { loadSharedConfig } from '../logseq/config-page-repo';
import { checkDbGraph, type LogseqSdk, type LogseqSdkError } from '../logseq/logseq-sdk';
import type { MutationExecutionContext, ResolvedTempRef } from '../logseq/mutation-executor';
import { loadGraphSnapshot } from '../logseq/snapshot-loader';

export type GraphJobTerminalFailure =
  | {
      readonly kind: 'token_invalidated';
      readonly error: UserFacingError;
    }
  | {
      readonly kind: 'config_missing';
      readonly error: UserFacingError;
    }
  | {
      readonly kind: 'invalid_config';
      readonly error: UserFacingError;
    }
  | {
      readonly kind: 'unsupported_graph';
      readonly reason: UnsupportedGraphReason;
    };

export interface PreparedGraphWriteSession {
  readonly sharedConfig: GraphSharedConfigV2;
  readonly snapshot: GraphSnapshot;
  readonly bindings: ResolvedBindings;
  readonly warnings: readonly SyncWarning[];
  readonly secrets: readonly string[];
  readonly token: string;
}

export interface PrepareGraphWriteSessionParams {
  readonly token: string;
  readonly onConfigLoaded?: (config: GraphSharedConfigV2) => void;
}

export type PrepareGraphWriteSessionResult =
  | { readonly ok: true; readonly session: PreparedGraphWriteSession }
  | { readonly ok: false; readonly failure: GraphJobTerminalFailure };

export interface LocalSyncEvidence {
  readonly anchoredDocIds: ReadonlySet<string>;
  readonly anchoredHighlightDocIds: ReadonlySet<string>;
}

export function buildTokenSecrets(token: string): readonly string[] {
  const trimmed = token.trim();
  const secrets: string[] = [];
  if (token.length > 0) {
    secrets.push(token);
  }
  if (trimmed.length > 0 && trimmed !== token) {
    secrets.push(trimmed);
  }
  return secrets;
}

export function createRedactedUserError(
  code: string,
  descriptor: ErrorDescriptor,
  recoverable: boolean,
  nowMs: number,
  secrets: readonly string[],
  rawDetail?: string,
): UserFacingError {
  return {
    code,
    descriptor: redactDescriptor(descriptor, secrets),
    ...(rawDetail !== undefined ? { rawDetail: redactText(rawDetail, secrets) } : {}),
    recoverable,
    occurredAt: new Date(nowMs).toISOString(),
  };
}

export function collectActiveBoundPropIdents(config: GraphSharedConfigV2): readonly string[] {
  const activeSpecs = getEnabledPropSpecs(extractPropEnablement(config));
  const idents: string[] = [];
  const seen = new Set<string>();
  for (const spec of activeSpecs) {
    const target = config.bindings.props[spec.slot].target;
    const ident =
      target.mode === 'existing' ? target.ident : (target.resolvedIdent ?? spec.defaultIdent);
    if (ident.length > 0 && !seen.has(ident)) {
      seen.add(ident);
      idents.push(ident);
    }
  }
  return idents;
}

export function extractLocalSyncEvidence(
  snapshot: GraphSnapshot,
  sourceId: SourceId = 'readwise-reader',
): LocalSyncEvidence {
  const anchoredDocIds = new Set<string>();
  const docIdsByPageEntityId = new Map<number, Set<string>>();

  for (const [anchor, page] of snapshot.pagesBySourceAnchor.entries()) {
    const parsed = parseAnchorKey(anchor);
    if (parsed === null || parsed.source !== sourceId || parsed.kind !== 'doc') {
      continue;
    }
    anchoredDocIds.add(parsed.remoteId);
    let pageDocIds = docIdsByPageEntityId.get(page.entityId);
    if (!pageDocIds) {
      pageDocIds = new Set<string>();
      docIdsByPageEntityId.set(page.entityId, pageDocIds);
    }
    pageDocIds.add(parsed.remoteId);
  }

  const anchoredHighlightDocIds = new Set<string>();
  for (const [anchor, block] of snapshot.managedBlocksBySourceAnchor.entries()) {
    const parsed = parseAnchorKey(anchor);
    if (parsed === null || parsed.source !== sourceId || parsed.kind !== 'highlight') {
      continue;
    }
    const pageDocIds = docIdsByPageEntityId.get(block.pageEntityId);
    if (!pageDocIds) {
      continue;
    }
    for (const remoteDocId of pageDocIds) {
      anchoredHighlightDocIds.add(remoteDocId);
    }
  }

  return {
    anchoredDocIds,
    anchoredHighlightDocIds,
  };
}

export function buildMutationExecutionContext(
  snapshot: GraphSnapshot,
  bindings: ResolvedBindings,
): MutationExecutionContext {
  const propTypesByIdent = new Map<string, PropValueType | (string & {})>();
  for (const [ident, prop] of snapshot.schema.propertiesByIdent) {
    propTypesByIdent.set(ident, prop.type);
  }
  for (const boundProp of Object.values(bindings.props)) {
    if (boundProp.enabled && !propTypesByIdent.has(boundProp.ident)) {
      propTypesByIdent.set(boundProp.ident, boundProp.type);
    }
  }

  const tagUuidByIdent = new Map<string, string>();
  for (const [ident, tag] of snapshot.schema.tagsByIdent) {
    if (tag.uuid.length > 0) {
      tagUuidByIdent.set(ident, tag.uuid);
    }
  }
  for (const boundTag of Object.values(bindings.tags)) {
    if (boundTag.enabled && boundTag.uuid && !tagUuidByIdent.has(boundTag.ident)) {
      tagUuidByIdent.set(boundTag.ident, boundTag.uuid);
    }
  }

  const existingPageUuids = new Set<string>();
  for (const page of snapshot.pagesBySourceAnchor.values()) {
    if (page.uuid.length > 0) {
      existingPageUuids.add(page.uuid);
    }
  }
  for (const page of snapshot.allPages) {
    if (page.uuid.length > 0) {
      existingPageUuids.add(page.uuid);
    }
  }

  return {
    propTypesByIdent,
    tagUuidByIdent,
    journalDates: new JournalDateResolver(),
    existingPageUuids,
    sharedTempRefs: new Map<string, ResolvedTempRef>(),
  };
}

export function prepareGraphWriteSession(
  params: PrepareGraphWriteSessionParams,
): Effect.Effect<PrepareGraphWriteSessionResult, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const secrets = buildTokenSecrets(params.token);

    const isDb = yield* checkDbGraph();
    if (!isDb) {
      return {
        ok: false as const,
        failure: {
          kind: 'unsupported_graph' as const,
          reason: 'not_db_graph' as const,
        },
      };
    }

    const loadedConfig = yield* loadSharedConfig();
    if (loadedConfig === null) {
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        ok: false as const,
        failure: {
          kind: 'config_missing' as const,
          error: createRedactedUserError(
            'CONFIG_PAGE_MISSING',
            { kind: 'config_missing' },
            true,
            nowMs,
            secrets,
          ),
        },
      };
    }
    if (loadedConfig.error !== undefined || !loadedConfig.config) {
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        ok: false as const,
        failure: {
          kind: 'invalid_config' as const,
          error: createRedactedUserError(
            'INVALID_GRAPH_CONFIG',
            {
              kind: 'config_malformed',
              ...(loadedConfig.errorKind !== undefined ? { errorKind: loadedConfig.errorKind } : {}),
              ...(loadedConfig.error !== undefined ? { detail: loadedConfig.error } : {}),
            },
            true,
            nowMs,
            secrets,
            loadedConfig.error,
          ),
        },
      };
    }

    const sharedConfig = loadedConfig.config;
    params.onConfigLoaded?.(sharedConfig);

    const activeBoundPropIdents = collectActiveBoundPropIdents(sharedConfig);
    const snapshot = yield* loadGraphSnapshot(activeBoundPropIdents);

    const validation = validateAndResolveConfig(sharedConfig, snapshot.schema, {
      allowPendingDefaults: false,
      allowMultiClassFallback: true,
    });
    if (!validation.ok) {
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        ok: false as const,
        failure: {
          kind: 'invalid_config' as const,
          error: createRedactedUserError(
            'INVALID_CONFIG_BINDINGS',
            { kind: 'config_bindings_invalid', issues: validation.issues },
            true,
            nowMs,
            secrets,
          ),
        },
      };
    }

    if (params.token.trim().length === 0) {
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        ok: false as const,
        failure: {
          kind: 'token_invalidated' as const,
          error: createRedactedUserError(
            'READER_AUTH_INVALID',
            { kind: 'token_missing' },
            true,
            nowMs,
            secrets,
          ),
        },
      };
    }

    return {
      ok: true as const,
      session: {
        sharedConfig,
        snapshot,
        bindings: validation.resolved,
        warnings: validation.warnings.map((warning) => redactWarning(warning, secrets)),
        secrets,
        token: params.token,
      },
    };
  });
}
