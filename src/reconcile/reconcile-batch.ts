import type { DocumentMutationPlan, RemoteDocBundle } from '../domain/types';
import type { CreateNodePageOp } from './node-ref-resolver';
import { createReconcileSharedState, reconcileDocument } from './reconcile-doc';
import type { ReconcileContext } from './reconcile-doc';

export interface BatchReconcileResult {
  readonly nodePageOps: readonly CreateNodePageOp[];
  readonly plans: readonly DocumentMutationPlan[];
}

export async function reconcileBatch(
  bundles: readonly RemoteDocBundle[],
  ctx: ReconcileContext,
): Promise<BatchReconcileResult> {
  const sharedState = createReconcileSharedState();
  const plans: DocumentMutationPlan[] = [];
  const nodePageOps: CreateNodePageOp[] = [];
  const nodePageOpIndexByTempId = new Map<string, number>();

  for (const bundle of bundles) {
    const plan = await reconcileDocument(bundle, ctx, sharedState);
    plans.push(plan);
    for (const op of plan.ops) {
      if (op.kind === 'create-node-page') {
        const existingIndex = nodePageOpIndexByTempId.get(op.tempId);
        if (existingIndex === undefined) {
          nodePageOpIndexByTempId.set(op.tempId, nodePageOps.length);
          nodePageOps.push(op);
        } else {
          const prev = nodePageOps[existingIndex]!;
          const merged = Array.from(new Set([...prev.tagIdents, ...op.tagIdents]));
          if (merged.length !== prev.tagIdents.length) {
            nodePageOps[existingIndex] = { ...prev, tagIdents: merged };
          }
        }
      }
    }
  }

  return {
    nodePageOps,
    plans,
  };
}
