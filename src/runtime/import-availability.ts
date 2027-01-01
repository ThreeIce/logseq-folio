import { evaluateSharedSchemaReadiness } from '../config/validator';
import type { SourceId } from '../domain/types';
import type { ControllerSnapshot } from './session-store';

export function isSourceImportAvailable(
  snapshot: ControllerSnapshot,
  sourceId: SourceId,
  hasSourceAdapter: boolean = true,
): boolean {
  if (!hasSourceAdapter) {
    return false;
  }
  if (
    snapshot.graph.status !== 'ready' ||
    snapshot.configPageUuid === null ||
    snapshot.graphConfig === null ||
    snapshot.schemaCatalog === null ||
    snapshot.localState === null
  ) {
    return false;
  }
  const sharedReady =
    snapshot.sharedSchemaReady ??
    evaluateSharedSchemaReadiness(snapshot.graphConfig, snapshot.schemaCatalog).ready;
  if (!sharedReady) {
    return false;
  }
  if (snapshot.sourceSchemaReadiness[sourceId].status !== 'ready') {
    return false;
  }
  if (!snapshot.localState.sources[sourceId].enabled) {
    return false;
  }
  const token =
    sourceId === 'zotero'
      ? snapshot.localState.sources.zotero.apiKey
      : snapshot.localState.sources['readwise-reader'].accessToken;
  if (token.trim().length === 0) {
    return false;
  }
  return snapshot.sources[sourceId].status !== 'disconnected';
}
