import * as Effect from 'effect/Effect';
import type {
  GraphSchemaCatalog,
  GraphSnapshot,
  ReferencePageIdentity,
  SourceId,
} from '../domain/types';
import { LogseqSdk, type LogseqSdkError, trySdkPromise } from './logseq-sdk';
import {
  ANCHORED_REFERENCE_INDEX_QUERY,
  Q1_SCHEMA_QUERY,
  Q3_ALL_PAGES_QUERY,
  Q4_PAGE_TAGS_QUERY,
  buildManagedEntitiesQuery,
  parseAnchoredReferenceIndex,
  parseGraphSnapshot,
  parseSchemaCatalog,
} from './snapshot-parser';

export function loadSchemaCatalog(): Effect.Effect<GraphSchemaCatalog, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const [rawAllProps, rawAllTags, rawQ1] = yield* Effect.all(
      [
        trySdkPromise('Editor.getAllProperties', () => sdk.Editor.getAllProperties()),
        trySdkPromise('Editor.getAllTags', () => sdk.Editor.getAllTags()),
        trySdkPromise('DB.datascriptQuery(Q1)', () =>
          sdk.DB.datascriptQuery<unknown>(Q1_SCHEMA_QUERY),
        ),
      ],
      { concurrency: 'unbounded' },
    );

    return parseSchemaCatalog(rawAllProps, rawAllTags, rawQ1);
  });
}

export function loadGraphSnapshot(
  activePropIdents: readonly string[],
): Effect.Effect<GraphSnapshot, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const schema = yield* loadSchemaCatalog();

    const q2Query = buildManagedEntitiesQuery(activePropIdents, schema);
    const [rawQ2, rawQ3, rawQ4] = yield* Effect.all(
      [
        trySdkPromise('DB.datascriptQuery(Q2)', () => sdk.DB.datascriptQuery<unknown>(q2Query)),
        trySdkPromise('DB.datascriptQuery(Q3)', () =>
          sdk.DB.datascriptQuery<unknown>(Q3_ALL_PAGES_QUERY),
        ),
        trySdkPromise('DB.datascriptQuery(Q4)', () =>
          sdk.DB.datascriptQuery<unknown>(Q4_PAGE_TAGS_QUERY),
        ),
      ],
      { concurrency: 'unbounded' },
    );

    return parseGraphSnapshot(schema, activePropIdents, rawQ2, rawQ3, rawQ4);
  });
}

export function loadAnchoredReferenceIndex(
  sourceId: SourceId = 'readwise-reader',
): Effect.Effect<ReadonlyMap<string, ReferencePageIdentity>, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const rawRows = yield* trySdkPromise('DB.datascriptQuery(anchoredReferenceIndex)', () =>
      sdk.DB.datascriptQuery<unknown>(ANCHORED_REFERENCE_INDEX_QUERY),
    );
    return parseAnchoredReferenceIndex(rawRows, sourceId);
  });
}
