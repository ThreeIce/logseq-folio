import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import type { GraphSharedConfigV3 } from '../config/graph-config';
import {
  evaluateSharedSchemaReadiness,
  evaluateSourceSchemaReadiness,
  validateAndResolveConfig,
} from '../config/validator';
import { redactText } from '../dev/redact';
import { parseAnchorKey } from '../domain/anchors';
import {
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  PUBLIC_PROP_SLOTS,
  SHARED_PROP_SLOTS,
  getSourcePropSlots,
} from '../domain/schema-specs';
import type {
  GraphSchemaCatalog,
  GraphSnapshot,
  PropValueType,
  PublicPropSlot,
  ResolvedBindings,
  SourceId,
  UserFacingError,
} from '../domain/types';
import {
  redactDescriptor,
  redactWarning,
  SOURCE_ERROR_CODES,
  type ErrorDescriptor,
  type SyncWarning,
  type UnsupportedGraphReason,
} from '../i18n/descriptors';
import { JournalDateResolver } from '../logseq/codecs';
import { loadSharedConfig } from '../logseq/config-page-repo';
import { checkDbGraph, LogseqSdk, type LogseqSdkError } from '../logseq/logseq-sdk';
import type { MutationExecutionContext, ResolvedTempRef } from '../logseq/mutation-executor';
import { ensureInternalProperty } from '../logseq/schema-manager';
import { loadGraphSnapshot } from '../logseq/snapshot-loader';
import type { SourceAuthError } from '../sources/types';

export type GraphJobTerminalFailure =
  | {
      readonly kind: 'token_invalidated';
      readonly sourceId: SourceId;
      readonly error: UserFacingError;
    }
  | {
      readonly kind: 'config_missing';
      readonly error: UserFacingError;
    }
  | {
      readonly kind: 'invalid_config';
      readonly configPageUuid: string;
      readonly error: UserFacingError;
      readonly schemaCatalog?: GraphSchemaCatalog;
      readonly graphConfig?: GraphSharedConfigV3;
      readonly unconfiguredOnly?: boolean;
    }
  | {
      readonly kind: 'source_schema_invalid';
      readonly sourceId: SourceId;
      readonly configPageUuid: string;
      readonly error: UserFacingError;
      readonly schemaCatalog?: GraphSchemaCatalog;
      readonly graphConfig?: GraphSharedConfigV3;
      readonly unconfiguredOnly?: boolean;
    }
  | {
      readonly kind: 'unsupported_graph';
      readonly reason: UnsupportedGraphReason;
    };

export interface PreparedGraphWriteSession {
  readonly sharedConfig: GraphSharedConfigV3;
  readonly configPageUuid: string;
  readonly snapshot: GraphSnapshot;
  readonly bindings: ResolvedBindings;
  readonly warnings: readonly SyncWarning[];
  readonly secrets: readonly string[];
  readonly token: string;
}

export interface PrepareGraphWriteSessionParams {
  readonly sourceId: SourceId;
  readonly token: string;
  readonly onConfigLoaded?: (config: GraphSharedConfigV3) => void;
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

export function mapSourceAuthDescriptor(
  sourceId: SourceId,
  error: Pick<SourceAuthError, 'code'>,
): ErrorDescriptor {
  if (error.code === SOURCE_ERROR_CODES.zoteroPermissionLibraryDenied) {
    return { kind: 'zotero_permission_library_denied' };
  }
  if (sourceId === 'zotero' || error.code === SOURCE_ERROR_CODES.zoteroKeyInvalid) {
    return { kind: 'zotero_key_invalid' };
  }
  return { kind: 'token_invalid' };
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

export function collectActiveBoundPropIdents(
  config: GraphSharedConfigV3,
  sourceId?: SourceId,
): readonly string[] {
  const slots: readonly PublicPropSlot[] =
    sourceId !== undefined
      ? [...SHARED_PROP_SLOTS, ...getSourcePropSlots(sourceId)]
      : PUBLIC_PROP_SLOTS;
  const idents: string[] = [];
  const seen = new Set<string>();
  const pushIdent = (ident: string | undefined): void => {
    if (ident !== undefined && ident.length > 0 && !seen.has(ident)) {
      seen.add(ident);
      idents.push(ident);
    }
  };
  for (const slot of slots) {
    const slotCfg = config.bindings.props[slot];
    if (!slotCfg.enabled) {
      continue;
    }
    const target = slotCfg.target;
    if (target.mode === 'existing') {
      pushIdent(target.ident);
    } else {
      pushIdent(target.resolvedIdent);
      for (const siblingSlot of PUBLIC_PROP_SLOTS) {
        if (siblingSlot === slot) {
          continue;
        }
        const siblingCfg = config.bindings.props[siblingSlot];
        if (
          siblingCfg.target.mode === 'default' &&
          siblingCfg.target.defaultKey === target.defaultKey
        ) {
          pushIdent(siblingCfg.target.resolvedIdent);
        }
      }
      pushIdent(DEFAULT_PROP_TARGETS[target.defaultKey].ident);
    }
  }
  return idents;
}

export function extractLocalSyncEvidence(
  snapshot: GraphSnapshot,
  sourceId: SourceId,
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
          configPageUuid: loadedConfig.pageUuid,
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

    const activeBoundPropIdents = collectActiveBoundPropIdents(sharedConfig, params.sourceId);
    const snapshot = yield* loadGraphSnapshot(activeBoundPropIdents);

    const sharedReadiness = evaluateSharedSchemaReadiness(sharedConfig, snapshot.schema);
    if (!sharedReadiness.ready) {
      const nowMs = yield* Clock.currentTimeMillis;
      const unconfiguredOnly = sharedReadiness.issues.length === 0;
      return {
        ok: false as const,
        failure: {
          kind: 'invalid_config' as const,
          configPageUuid: loadedConfig.pageUuid,
          schemaCatalog: snapshot.schema,
          graphConfig: sharedConfig,
          ...(unconfiguredOnly ? { unconfiguredOnly: true } : {}),
          error: createRedactedUserError(
            unconfiguredOnly
              ? SOURCE_ERROR_CODES.schemaNotInitialized
              : 'INVALID_CONFIG_BINDINGS',
            unconfiguredOnly
              ? { kind: 'schema_not_initialized' }
              : { kind: 'config_bindings_invalid', issues: sharedReadiness.issues },
            true,
            nowMs,
            secrets,
          ),
        },
      };
    }

    const sourceReadiness = evaluateSourceSchemaReadiness(
      params.sourceId,
      sharedConfig,
      snapshot.schema,
    );
    if (sourceReadiness.status !== 'ready') {
      const nowMs = yield* Clock.currentTimeMillis;
      const issues = sourceReadiness.status === 'unready' ? sourceReadiness.issues : [];
      const unconfiguredOnly = issues.length === 0;
      return {
        ok: false as const,
        failure: {
          kind: 'source_schema_invalid' as const,
          sourceId: params.sourceId,
          configPageUuid: loadedConfig.pageUuid,
          schemaCatalog: snapshot.schema,
          graphConfig: sharedConfig,
          ...(unconfiguredOnly ? { unconfiguredOnly: true } : {}),
          error: createRedactedUserError(
            SOURCE_ERROR_CODES.sourceSchemaInvalid,
            unconfiguredOnly
              ? { kind: 'source_schema_not_initialized', sourceId: params.sourceId }
              : {
                  kind: 'source_schema_invalid',
                  sourceId: params.sourceId,
                  issues,
                },
            true,
            nowMs,
            secrets,
          ),
        },
      };
    }

    const validation = validateAndResolveConfig(sharedConfig, snapshot.schema, {
      scope: { kind: 'source_effective', sourceId: params.sourceId },
      allowPendingDefaults: false,
      allowMultiClassFallback: true,
    });
    if (!validation.ok) {
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        ok: false as const,
        failure: {
          kind: 'source_schema_invalid' as const,
          sourceId: params.sourceId,
          configPageUuid: loadedConfig.pageUuid,
          schemaCatalog: snapshot.schema,
          error: createRedactedUserError(
            SOURCE_ERROR_CODES.sourceSchemaInvalid,
            {
              kind: 'source_schema_invalid',
              sourceId: params.sourceId,
              issues: validation.issues,
            },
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
          sourceId: params.sourceId,
          error: createRedactedUserError(
            params.sourceId === 'zotero'
              ? SOURCE_ERROR_CODES.zoteroKeyInvalid
              : 'READER_AUTH_INVALID',
            { kind: 'token_missing', sourceId: params.sourceId },
            true,
            nowMs,
            secrets,
          ),
        },
      };
    }

    const sdk = yield* LogseqSdk;
    if (
      !snapshot.schema.propertiesByIdent.has(INTERNAL_PROPS.syncBaseline.ident) &&
      typeof sdk.Editor?.upsertProperty === 'function' &&
      typeof sdk.Editor?.getProperty === 'function'
    ) {
      yield* ensureInternalProperty(INTERNAL_PROPS.syncBaseline, snapshot.schema);
    }

    return {
      ok: true as const,
      session: {
        sharedConfig,
        configPageUuid: loadedConfig.pageUuid,
        snapshot,
        bindings: validation.resolved,
        warnings: validation.warnings.map((warning) => redactWarning(warning, secrets)),
        secrets,
        token: params.token,
      },
    };
  });
}
