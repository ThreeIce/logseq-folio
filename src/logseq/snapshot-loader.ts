import * as Effect from 'effect/Effect';
import type {
  GraphSchemaCatalog,
  GraphSnapshot,
  ReferencePageIdentity,
  SourceId,
} from '../domain/types';
import {
  getActiveAllProperties,
  getActiveAllTags,
  runActiveDatascriptQuery,
} from './active-graph';
import type { LogseqSdk, LogseqSdkError } from './logseq-sdk';
import {
  ANCHORED_REFERENCE_INDEX_ACTIVE_QUERY,
  Q1_SCHEMA_ACTIVE_QUERY,
  Q3_ALL_PAGES_ACTIVE_QUERY,
  Q4_PAGE_TAGS_ACTIVE_QUERY,
  buildManagedEntitiesActiveQuery,
  parseAnchoredReferenceIndex,
  parseGraphSnapshot,
  parseSchemaCatalog,
} from './snapshot-parser';

export function loadSchemaCatalog(): Effect.Effect<GraphSchemaCatalog, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const [rawAllProps, rawAllTags, rawQ1] = yield* Effect.all(
      [
        getActiveAllProperties(),
        getActiveAllTags(),
        runActiveDatascriptQuery<unknown>('DB.datascriptQuery(Q1)', Q1_SCHEMA_ACTIVE_QUERY),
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
    const schema = yield* loadSchemaCatalog();

    const q2Query = buildManagedEntitiesActiveQuery(activePropIdents, schema);
    const [rawQ2, rawQ3, rawQ4] = yield* Effect.all(
      [
        runActiveDatascriptQuery<unknown>('DB.datascriptQuery(Q2)', q2Query),
        runActiveDatascriptQuery<unknown>('DB.datascriptQuery(Q3)', Q3_ALL_PAGES_ACTIVE_QUERY),
        runActiveDatascriptQuery<unknown>('DB.datascriptQuery(Q4)', Q4_PAGE_TAGS_ACTIVE_QUERY),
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
    const rawRows = yield* runActiveDatascriptQuery<unknown>(
      'DB.datascriptQuery(anchoredReferenceIndex)',
      ANCHORED_REFERENCE_INDEX_ACTIVE_QUERY,
    );
    return parseAnchoredReferenceIndex(rawRows, sourceId);
  });
}
