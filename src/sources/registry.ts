import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import type { SourceId } from '../domain/types';
import { SourceNotFoundError, type SourceAdapter } from './types';

export interface SourceRegistryShape {
  readonly get: (sourceId: SourceId) => SourceAdapter | undefined;
  readonly require: (sourceId: SourceId) => Effect.Effect<SourceAdapter, SourceNotFoundError>;
  readonly list: () => readonly SourceAdapter[];
}

export function createSourceRegistry(
  adapters: readonly SourceAdapter[],
): SourceRegistryShape {
  const byId = new Map<SourceId, SourceAdapter>();
  for (const adapter of adapters) {
    byId.set(adapter.sourceId, adapter);
  }
  return {
    get: (sourceId) => byId.get(sourceId),
    require: (sourceId) => {
      const adapter = byId.get(sourceId);
      if (!adapter) {
        return Effect.fail(
          new SourceNotFoundError({
            sourceId,
            remoteDocId: '',
            message: `Source adapter not registered: ${sourceId}`,
          }),
        );
      }
      return Effect.succeed(adapter);
    },
    list: () => Array.from(byId.values()),
  };
}

export class SourceRegistry extends Context.Service<SourceRegistry, SourceRegistryShape>()(
  '@logseq-folio/SourceRegistry',
) {
  static readonly layer = (
    adapters: readonly SourceAdapter[],
  ): Layer.Layer<SourceRegistry> => Layer.succeed(SourceRegistry, createSourceRegistry(adapters));
}
