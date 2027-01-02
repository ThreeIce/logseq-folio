import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import {
  markSharedScopeConfigured,
  markSourceScopeConfigured,
  type GraphSharedConfigV3,
  type PropSlotBindingConfig,
  type ReadwiseAdmissionRules,
  type ReadwiseImportRules,
  type SourceTagSlotBindingConfig,
  type ZoteroAdmissionRules,
} from '../config/graph-config';
import {
  DEFAULT_STARTUP_DELAY_SECONDS,
  MIN_POLL_INTERVAL_MINUTES,
  type PerGraphLocalState,
} from '../config/local-config';
import {
  evaluateSharedSchemaReadiness,
  validateAndResolveConfig,
  type ValidationIssue,
} from '../config/validator';
import { redactError } from '../dev/redact';
import {
  PUBLIC_TAG_SLOTS,
  SHARED_NODE_PROP_SLOTS,
  SHARED_PROP_SLOTS,
  getSourceNodePropSlots,
  getSourcePropSlots,
} from '../domain/schema-specs';
import type {
  GraphSchemaCatalog,
  NodePropSlot,
  PublicPropSlot,
  PublicTagSlot,
  SourceId,
  UserFacingError,
} from '../domain/types';
import { SOURCE_ERROR_CODES, type ErrorDescriptor } from '../i18n/descriptors';
import type { SupportedLocale } from '../i18n/locale';
import { saveSharedConfig } from '../logseq/config-page-repo';
import type { LogseqSdk } from '../logseq/logseq-sdk';
import { provisionSchemaAndMounts } from '../logseq/schema-manager';
import { loadSchemaCatalog } from '../logseq/snapshot-loader';
import {
  SourceAuthError,
  type SourceAdapter,
  type SourceCredentials,
  type VerifyCredentialsResult,
} from '../sources/types';
import { buildTokenSecrets, mapSourceAuthDescriptor } from './write-session';

export interface SourceSchemaBindingsInput {
  readonly tags?: Partial<Record<PublicTagSlot, SourceTagSlotBindingConfig>>;
  readonly props?: Partial<Record<PublicPropSlot, PropSlotBindingConfig>>;
  readonly multiClassDefaultTagIdents?: Partial<Record<NodePropSlot, string | undefined>>;
  readonly propOptions?: {
    readonly zoteroTags?: { readonly excludeAutoTags: boolean };
  };
}

export interface SaveReadwiseSourceSettingsInput {
  readonly token?: string;
  readonly autoSyncEnabled?: boolean;
  readonly pollIntervalMinutes?: number;
  readonly startupDelaySeconds?: number;
  readonly admission?: ReadwiseAdmissionRules;
  readonly importRules?: ReadwiseImportRules;
  readonly schema?: SourceSchemaBindingsInput;
}

export interface SaveZoteroSourceSettingsInput {
  readonly token?: string;
  readonly autoSyncEnabled?: boolean;
  readonly pollIntervalMinutes?: number;
  readonly startupDelaySeconds?: number;
  readonly admission?: ZoteroAdmissionRules;
  readonly schema?: SourceSchemaBindingsInput;
}

export type SaveSourceSettingsInput =
  | SaveReadwiseSourceSettingsInput
  | SaveZoteroSourceSettingsInput;

export type InitializeSourceSchemaInput = SaveSourceSettingsInput;

export type EnableSourceInput = SaveSourceSettingsInput;

export type SaveSchemaResult =
  | {
      readonly ok: true;
      readonly config: GraphSharedConfigV3;
      readonly configPageUuid: string;
    }
  | {
      readonly ok: false;
      readonly error: UserFacingError;
      readonly issues?: readonly ValidationIssue[];
    };

export type InitializeSourceSchemaResult =
  | {
      readonly ok: true;
      readonly sourceId: SourceId;
      readonly config: GraphSharedConfigV3;
      readonly localState: PerGraphLocalState;
    }
  | {
      readonly ok: false;
      readonly sourceId: SourceId;
      readonly error: UserFacingError;
      readonly issues?: readonly ValidationIssue[];
    };

export type SaveSourceSettingsResult =
  | {
      readonly ok: true;
      readonly sourceId: SourceId;
      readonly config: GraphSharedConfigV3;
      readonly localState: PerGraphLocalState;
      readonly verified: VerifyCredentialsResult | null;
      readonly downgradedToDisabled?: 'empty_credentials' | 'invalid_credentials';
      readonly credentialError?: UserFacingError;
    }
  | {
      readonly ok: false;
      readonly sourceId: SourceId;
      readonly error: UserFacingError;
      readonly issues?: readonly ValidationIssue[];
    };

export type EnableSourceResult =
  | {
      readonly ok: true;
      readonly sourceId: SourceId;
      readonly config: GraphSharedConfigV3;
      readonly localState: PerGraphLocalState;
      readonly verified: VerifyCredentialsResult;
    }
  | {
      readonly ok: false;
      readonly sourceId: SourceId;
      readonly error: UserFacingError;
      readonly issues?: readonly ValidationIssue[];
    };

export type DisableSourceResult =
  | {
      readonly ok: true;
      readonly sourceId: SourceId;
      readonly localState: PerGraphLocalState;
    }
  | {
      readonly ok: false;
      readonly sourceId: SourceId;
      readonly error: UserFacingError;
    };

export type SourceCredentialTestResult =
  | VerifyCredentialsResult
  | {
      readonly ok: false;
      readonly code?: string;
      readonly message: string;
      readonly error?: UserFacingError;
    };

export type MakeUserErrorFn = (
  code: string,
  descriptor: ErrorDescriptor,
  recoverable: boolean,
  nowMs: number,
  secrets?: readonly string[],
  rawDetail?: string,
) => UserFacingError;

export function clampPollIntervalMinutes(minutes: number): number {
  if (!Number.isFinite(minutes)) {
    return MIN_POLL_INTERVAL_MINUTES;
  }
  return Math.max(MIN_POLL_INTERVAL_MINUTES, Math.floor(minutes));
}

export function clampStartupDelaySeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) {
    return DEFAULT_STARTUP_DELAY_SECONDS;
  }
  return Math.max(0, Math.floor(seconds));
}

export function mergeSharedSchemaIntoConfig(
  base: GraphSharedConfigV3,
  nextShared: GraphSharedConfigV3,
): GraphSharedConfigV3 {
  const props: Record<PublicPropSlot, PropSlotBindingConfig> = {
    ...base.bindings.props,
  };
  for (const slot of SHARED_PROP_SLOTS) {
    props[slot] = nextShared.bindings.props[slot];
  }

  const multiClassDefaultTagIdents: Partial<Record<NodePropSlot, string>> = {
    ...base.bindings.multiClassDefaultTagIdents,
  };
  for (const slot of SHARED_NODE_PROP_SLOTS) {
    const nextValue = nextShared.bindings.multiClassDefaultTagIdents[slot];
    if (nextValue !== undefined && nextValue.trim().length > 0) {
      multiClassDefaultTagIdents[slot] = nextValue;
    } else {
      delete multiClassDefaultTagIdents[slot];
    }
  }

  return {
    ...base,
    titleSanitization: nextShared.titleSanitization,
    bindings: {
      tags: nextShared.bindings.tags,
      sourceTags: base.bindings.sourceTags,
      props,
      multiClassDefaultTagIdents,
      propOptions: {
        ...base.bindings.propOptions,
        author: nextShared.bindings.propOptions.author,
      },
    },
  };
}

export function mergeSourceDraftIntoConfig(
  base: GraphSharedConfigV3,
  sourceId: SourceId,
  input: SaveSourceSettingsInput,
): GraphSharedConfigV3 {
  let sourceTags = base.bindings.sourceTags;
  if (input.schema?.tags !== undefined) {
    const nextSourceSlots: Record<PublicTagSlot, SourceTagSlotBindingConfig> = {
      ...base.bindings.sourceTags[sourceId],
    };
    for (const slot of PUBLIC_TAG_SLOTS) {
      const nextSlot = input.schema.tags[slot];
      if (nextSlot === undefined) {
        continue;
      }
      const prevSlot = base.bindings.sourceTags[sourceId][slot];
      if (
        prevSlot.target.mode === 'default' &&
        nextSlot.target.mode === 'default' &&
        nextSlot.target.resolvedIdent === undefined &&
        prevSlot.target.resolvedIdent !== undefined
      ) {
        nextSourceSlots[slot] = {
          ...nextSlot,
          target: {
            mode: 'default',
            resolvedIdent: prevSlot.target.resolvedIdent,
          },
        };
      } else {
        nextSourceSlots[slot] = nextSlot;
      }
    }
    sourceTags = {
      ...base.bindings.sourceTags,
      [sourceId]: nextSourceSlots,
    };
  }

  const props: Record<PublicPropSlot, PropSlotBindingConfig> = {
    ...base.bindings.props,
  };
  if (input.schema?.props !== undefined) {
    for (const slot of getSourcePropSlots(sourceId)) {
      const nextSlot = input.schema.props[slot];
      if (nextSlot === undefined) {
        continue;
      }
      const prevSlot = base.bindings.props[slot];
      if (
        prevSlot.target.mode === 'default' &&
        nextSlot.target.mode === 'default' &&
        prevSlot.target.defaultKey === nextSlot.target.defaultKey &&
        nextSlot.target.resolvedIdent === undefined &&
        prevSlot.target.resolvedIdent !== undefined
      ) {
        props[slot] = {
          ...nextSlot,
          target: {
            mode: 'default',
            defaultKey: nextSlot.target.defaultKey,
            resolvedIdent: prevSlot.target.resolvedIdent,
          },
        };
      } else {
        props[slot] = nextSlot;
      }
    }
  }

  const multiClassDefaultTagIdents: Partial<Record<NodePropSlot, string>> = {
    ...base.bindings.multiClassDefaultTagIdents,
  };
  if (input.schema?.multiClassDefaultTagIdents !== undefined) {
    for (const slot of getSourceNodePropSlots(sourceId)) {
      if (!(slot in input.schema.multiClassDefaultTagIdents)) {
        continue;
      }
      const nextValue = input.schema.multiClassDefaultTagIdents[slot];
      if (nextValue !== undefined && nextValue.trim().length > 0) {
        multiClassDefaultTagIdents[slot] = nextValue;
      } else {
        delete multiClassDefaultTagIdents[slot];
      }
    }
  }

  const propOptions =
    sourceId === 'zotero' && input.schema?.propOptions?.zoteroTags !== undefined
      ? {
          ...base.bindings.propOptions,
          zoteroTags: input.schema.propOptions.zoteroTags,
        }
      : base.bindings.propOptions;

  let sources = base.sources;
  if (sourceId === 'readwise-reader') {
    const rwInput = input as SaveReadwiseSourceSettingsInput;
    if (rwInput.admission !== undefined || rwInput.importRules !== undefined) {
      sources = {
        ...base.sources,
        'readwise-reader': {
          admission: rwInput.admission ?? base.sources['readwise-reader'].admission,
          importRules: rwInput.importRules ?? base.sources['readwise-reader'].importRules,
        },
      };
    }
  } else {
    const zInput = input as SaveZoteroSourceSettingsInput;
    if (zInput.admission !== undefined) {
      sources = {
        ...base.sources,
        zotero: {
          admission: zInput.admission,
        },
      };
    }
  }

  return {
    ...base,
    sources,
    bindings: {
      ...base.bindings,
      sourceTags,
      props,
      multiClassDefaultTagIdents,
      propOptions,
    },
  };
}

function isSamePropSlotBinding(
  a: PropSlotBindingConfig,
  b: PropSlotBindingConfig,
): boolean {
  if (a.enabled !== b.enabled || a.target.mode !== b.target.mode) {
    return false;
  }
  if (a.target.mode === 'existing' && b.target.mode === 'existing') {
    return a.target.ident === b.target.ident;
  }
  if (a.target.mode === 'default' && b.target.mode === 'default') {
    return (
      a.target.defaultKey === b.target.defaultKey &&
      a.target.resolvedIdent === b.target.resolvedIdent
    );
  }
  return false;
}

export function computeAllowedPendingDefaultPropSlots(
  persisted: GraphSharedConfigV3,
  draft: GraphSharedConfigV3,
  sourceId: SourceId,
): ReadonlySet<PublicPropSlot> {
  const allowed = new Set<PublicPropSlot>();
  for (const slot of getSourcePropSlots(sourceId)) {
    const prev = persisted.bindings.props[slot];
    const next = draft.bindings.props[slot];
    if (!next.enabled || next.target.mode !== 'default') {
      continue;
    }
    const newlyEnabled = !prev.enabled;
    const reboundTarget =
      prev.target.mode !== 'default' ||
      prev.target.defaultKey !== next.target.defaultKey ||
      (prev.target.resolvedIdent !== undefined &&
        next.target.resolvedIdent !== undefined &&
        prev.target.resolvedIdent !== next.target.resolvedIdent);
    if (newlyEnabled || reboundTarget) {
      allowed.add(slot);
    }
  }
  return allowed;
}

function isSameSourceTagSlotBinding(
  a: SourceTagSlotBindingConfig,
  b: SourceTagSlotBindingConfig,
): boolean {
  if (a.enabled !== b.enabled || a.target.mode !== b.target.mode) {
    return false;
  }
  if (a.target.mode === 'shared' && b.target.mode === 'shared') {
    return true;
  }
  if (a.target.mode === 'existing' && b.target.mode === 'existing') {
    return a.target.ident === b.target.ident;
  }
  if (a.target.mode === 'default' && b.target.mode === 'default') {
    return a.target.resolvedIdent === b.target.resolvedIdent;
  }
  return false;
}

export function computeAllowedPendingDefaultTagSlots(
  persisted: GraphSharedConfigV3,
  draft: GraphSharedConfigV3,
  sourceId: SourceId,
): ReadonlySet<PublicTagSlot> {
  const allowed = new Set<PublicTagSlot>();
  for (const slot of PUBLIC_TAG_SLOTS) {
    const prev = persisted.bindings.sourceTags[sourceId][slot];
    const next = draft.bindings.sourceTags[sourceId][slot];
    if (!next.enabled || next.target.mode !== 'default') {
      continue;
    }
    const newlyEnabled = !prev.enabled;
    const reboundTarget =
      prev.target.mode !== 'default' ||
      (prev.target.resolvedIdent !== undefined &&
        next.target.resolvedIdent !== undefined &&
        prev.target.resolvedIdent !== next.target.resolvedIdent);
    if (newlyEnabled || reboundTarget) {
      allowed.add(slot);
    }
  }
  return allowed;
}

export function hasSourceTagBindingChanges(
  persisted: GraphSharedConfigV3,
  draft: GraphSharedConfigV3,
  sourceId: SourceId,
): boolean {
  for (const slot of PUBLIC_TAG_SLOTS) {
    if (
      !isSameSourceTagSlotBinding(
        persisted.bindings.sourceTags[sourceId][slot],
        draft.bindings.sourceTags[sourceId][slot],
      )
    ) {
      return true;
    }
  }
  return false;
}

export function hasSourcePropBindingChanges(
  persisted: GraphSharedConfigV3,
  draft: GraphSharedConfigV3,
  sourceId: SourceId,
): boolean {
  for (const slot of getSourcePropSlots(sourceId)) {
    if (!isSamePropSlotBinding(persisted.bindings.props[slot], draft.bindings.props[slot])) {
      return true;
    }
  }
  return false;
}

export function hasSourceSchemaBindingChanges(
  persisted: GraphSharedConfigV3,
  draft: GraphSharedConfigV3,
  sourceId: SourceId,
): boolean {
  return (
    hasSourcePropBindingChanges(persisted, draft, sourceId) ||
    hasSourceTagBindingChanges(persisted, draft, sourceId)
  );
}

export function hasSourceSharedConfigChanges(
  persisted: GraphSharedConfigV3,
  draft: GraphSharedConfigV3,
  sourceId: SourceId,
): boolean {
  if (hasSourceSchemaBindingChanges(persisted, draft, sourceId)) {
    return true;
  }
  for (const slot of getSourceNodePropSlots(sourceId)) {
    if (
      persisted.bindings.multiClassDefaultTagIdents[slot] !==
      draft.bindings.multiClassDefaultTagIdents[slot]
    ) {
      return true;
    }
  }
  if (
    sourceId === 'zotero' &&
    persisted.bindings.propOptions.zoteroTags.excludeAutoTags !==
      draft.bindings.propOptions.zoteroTags.excludeAutoTags
  ) {
    return true;
  }
  return JSON.stringify(persisted.sources[sourceId]) !== JSON.stringify(draft.sources[sourceId]);
}

export interface SharedSchemaSavePipelineParams {
  readonly mode: 'initialize' | 'save_config';
  readonly draftConfig: GraphSharedConfigV3;
  readonly existingConfigPageUuid: string | null;
  readonly locale: SupportedLocale;
  readonly onSchemaCatalogLoaded: (catalog: GraphSchemaCatalog) => void;
  readonly makeError: MakeUserErrorFn;
}

export type SchemaSavePipelineResult =
  | {
      readonly ok: true;
      readonly config: GraphSharedConfigV3;
      readonly configPageUuid: string;
      readonly schemaCatalog: GraphSchemaCatalog;
    }
  | {
      readonly ok: false;
      readonly stage: 'validation' | 'provision';
      readonly error: UserFacingError;
      readonly issues?: readonly ValidationIssue[];
    };

export function executeSharedSchemaSavePipeline(
  params: SharedSchemaSavePipelineParams,
): Effect.Effect<SchemaSavePipelineResult, never, LogseqSdk> {
  return Effect.gen(function* () {
    const provisionFailure = (error: unknown): Effect.Effect<SchemaSavePipelineResult> =>
      Effect.map(Clock.currentTimeMillis, (nowMs) => {
        const detail = redactError(error);
        return {
          ok: false as const,
          stage: 'provision' as const,
          error: params.makeError(
            params.mode === 'initialize' ? 'INIT_PROVISION_FAILED' : 'SAVE_CONFIG_FAILED',
            { kind: 'raw', detail },
            true,
            nowMs,
            [],
            detail,
          ),
        };
      });

    const catalogExit = yield* Effect.exit(loadSchemaCatalog());
    if (Exit.isFailure(catalogExit)) {
      if (Exit.hasInterrupts(catalogExit)) {
        return yield* Effect.interrupt;
      }
      return yield* provisionFailure(Cause.squash(catalogExit.cause));
    }

    const catalog = catalogExit.value;
    params.onSchemaCatalogLoaded(catalog);

    const validation = validateAndResolveConfig(params.draftConfig, catalog, {
      scope: { kind: 'shared' },
      allowPendingDefaults: true,
      allowMultiClassFallback: false,
    });
    if (!validation.ok) {
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        ok: false as const,
        stage: 'validation' as const,
        error: params.makeError(
          'INVALID_CONFIG_BINDINGS',
          { kind: 'config_bindings_invalid', issues: validation.issues },
          true,
          nowMs,
        ),
        issues: validation.issues,
      };
    }

    const provisionExit = yield* Effect.exit(
      Effect.gen(function* () {
        const provisioned = yield* provisionSchemaAndMounts(params.draftConfig, catalog, {
          kind: 'shared',
        });
        const nowMs = yield* Clock.currentTimeMillis;
        const configToSave: GraphSharedConfigV3 = markSharedScopeConfigured({
          ...provisioned.updatedConfig,
          updatedAt: new Date(nowMs).toISOString(),
        });
        const saved = yield* saveSharedConfig(
          configToSave,
          params.existingConfigPageUuid ?? undefined,
          { locale: params.locale },
        );
        const refreshedCatalog = yield* loadSchemaCatalog();
        return {
          config: configToSave,
          configPageUuid: saved.pageUuid,
          schemaCatalog: refreshedCatalog,
        };
      }),
    );

    if (Exit.isFailure(provisionExit)) {
      if (Exit.hasInterrupts(provisionExit)) {
        return yield* Effect.interrupt;
      }
      return yield* provisionFailure(Cause.squash(provisionExit.cause));
    }

    return {
      ok: true as const,
      ...provisionExit.value,
    };
  });
}

export interface SourceSchemaSavePipelineParams {
  readonly sourceId: SourceId;
  readonly mode: 'initialize' | 'save_config';
  readonly draftConfig: GraphSharedConfigV3;
  readonly existingConfigPageUuid: string;
  readonly locale: SupportedLocale;
  readonly catalog?: GraphSchemaCatalog;
  readonly allowPendingDefaults: boolean;
  readonly allowedPendingDefaultPropSlots?: ReadonlySet<PublicPropSlot>;
  readonly allowedPendingDefaultTagSlots?: ReadonlySet<PublicTagSlot>;
  readonly onSchemaCatalogLoaded: (catalog: GraphSchemaCatalog) => void;
  readonly makeError: MakeUserErrorFn;
}

export type SourceSchemaSavePipelineResult =
  | {
      readonly ok: true;
      readonly config: GraphSharedConfigV3;
      readonly configPageUuid: string;
      readonly schemaCatalog: GraphSchemaCatalog;
    }
  | {
      readonly ok: false;
      readonly stage: 'shared_validation' | 'source_validation' | 'provision';
      readonly schemaCatalog?: GraphSchemaCatalog;
      readonly error: UserFacingError;
      readonly issues?: readonly ValidationIssue[];
    };

export function executeSourceSchemaSavePipeline(
  params: SourceSchemaSavePipelineParams,
): Effect.Effect<SourceSchemaSavePipelineResult, never, LogseqSdk> {
  return Effect.gen(function* () {
    const provisionFailure = (error: unknown): Effect.Effect<SourceSchemaSavePipelineResult> =>
      Effect.map(Clock.currentTimeMillis, (nowMs) => {
        const detail = redactError(error);
        return {
          ok: false as const,
          stage: 'provision' as const,
          error: params.makeError(
            params.mode === 'initialize' ? 'INIT_PROVISION_FAILED' : 'SAVE_SOURCE_SETTINGS_FAILED',
            { kind: 'raw', detail },
            true,
            nowMs,
            [],
            detail,
          ),
        };
      });

    let catalog = params.catalog;
    if (catalog === undefined) {
      const catalogExit = yield* Effect.exit(loadSchemaCatalog());
      if (Exit.isFailure(catalogExit)) {
        if (Exit.hasInterrupts(catalogExit)) {
          return yield* Effect.interrupt;
        }
        return yield* provisionFailure(Cause.squash(catalogExit.cause));
      }
      catalog = catalogExit.value;
      params.onSchemaCatalogLoaded(catalog);
    }

    const sharedReadiness = evaluateSharedSchemaReadiness(params.draftConfig, catalog);
    if (!sharedReadiness.ready) {
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        ok: false as const,
        stage: 'shared_validation' as const,
        schemaCatalog: catalog,
        error: params.makeError(
          sharedReadiness.issues.length > 0
            ? 'INVALID_CONFIG_BINDINGS'
            : SOURCE_ERROR_CODES.schemaNotInitialized,
          sharedReadiness.issues.length > 0
            ? { kind: 'config_bindings_invalid', issues: sharedReadiness.issues }
            : { kind: 'schema_not_initialized' },
          true,
          nowMs,
        ),
        issues: sharedReadiness.issues,
      };
    }

    const sourceValidation = validateAndResolveConfig(params.draftConfig, catalog, {
      scope: { kind: 'source_only', sourceId: params.sourceId },
      allowPendingDefaults: params.allowPendingDefaults,
      allowMultiClassFallback: false,
      ...(params.allowedPendingDefaultPropSlots !== undefined
        ? { allowedPendingDefaultPropSlots: params.allowedPendingDefaultPropSlots }
        : {}),
      ...(params.allowedPendingDefaultTagSlots !== undefined
        ? { allowedPendingDefaultTagSlots: params.allowedPendingDefaultTagSlots }
        : {}),
    });
    if (!sourceValidation.ok) {
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        ok: false as const,
        stage: 'source_validation' as const,
        schemaCatalog: catalog,
        error: params.makeError(
          SOURCE_ERROR_CODES.sourceSchemaInvalid,
          {
            kind: 'source_schema_invalid',
            sourceId: params.sourceId,
            issues: sourceValidation.issues,
          },
          true,
          nowMs,
        ),
        issues: sourceValidation.issues,
      };
    }

    const liveCatalog = catalog;
    const provisionExit = yield* Effect.exit(
      Effect.gen(function* () {
        const provisioned = yield* provisionSchemaAndMounts(params.draftConfig, liveCatalog, {
          kind: 'source',
          sourceId: params.sourceId,
        });
        const nowMs = yield* Clock.currentTimeMillis;
        const configToSave: GraphSharedConfigV3 = markSourceScopeConfigured(
          {
            ...provisioned.updatedConfig,
            updatedAt: new Date(nowMs).toISOString(),
          },
          params.sourceId,
        );
        const saved = yield* saveSharedConfig(configToSave, params.existingConfigPageUuid, {
          locale: params.locale,
        });
        const refreshedCatalog = yield* loadSchemaCatalog();
        return {
          config: configToSave,
          configPageUuid: saved.pageUuid,
          schemaCatalog: refreshedCatalog,
        };
      }),
    );

    if (Exit.isFailure(provisionExit)) {
      if (Exit.hasInterrupts(provisionExit)) {
        return yield* Effect.interrupt;
      }
      return yield* provisionFailure(Cause.squash(provisionExit.cause));
    }

    return {
      ok: true as const,
      ...provisionExit.value,
    };
  });
}

export type VerifySourceCredentialsOutcome =
  | { readonly ok: true; readonly verified: VerifyCredentialsResult }
  | {
      readonly ok: false;
      readonly isAuthFailure: boolean;
      readonly error: UserFacingError;
    };

export function verifySourceCredentialsWithError(params: {
  readonly sourceId: SourceId;
  readonly sourceAdapter: Pick<SourceAdapter, 'verifyCredentials'> | undefined;
  readonly credentials: SourceCredentials;
  readonly makeError: MakeUserErrorFn;
}): Effect.Effect<VerifySourceCredentialsOutcome> {
  return Effect.gen(function* () {
    const secrets = buildTokenSecrets(params.credentials.token);
    if (!params.sourceAdapter) {
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        ok: false as const,
        isAuthFailure: false,
        error: params.makeError(
          SOURCE_ERROR_CODES.sourceNotConfigured,
          { kind: 'source_not_configured', sourceId: params.sourceId },
          true,
          nowMs,
          secrets,
        ),
      };
    }

    const authExit = yield* Effect.exit(
      params.sourceAdapter.verifyCredentials(params.credentials),
    );
    if (Exit.isFailure(authExit)) {
      if (Exit.hasInterrupts(authExit)) {
        return yield* Effect.interrupt;
      }
      const error = Cause.squash(authExit.cause);
      const isAuthFailure = error instanceof SourceAuthError;
      const detail = redactError(error, secrets);
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        ok: false as const,
        isAuthFailure,
        error: params.makeError(
          isAuthFailure ? error.code : 'TOKEN_VERIFY_FAILED',
          isAuthFailure
            ? mapSourceAuthDescriptor(params.sourceId, error)
            : { kind: 'raw', detail },
          true,
          nowMs,
          secrets,
          detail,
        ),
      };
    }

    return {
      ok: true as const,
      verified: authExit.value,
    };
  });
}
