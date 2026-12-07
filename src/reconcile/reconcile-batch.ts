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
  const seenNodeTempIds = new Set<string>();

  for (const bundle of bundles) {
    const plan = await reconcileDocument(bundle, ctx, sharedState);
    plans.push(plan);
    for (const op of plan.ops) {
      if (op.kind === 'create-node-page' && !seenNodeTempIds.has(op.tempId)) {
        seenNodeTempIds.add(op.tempId);
        nodePageOps.push(op);
      }
    }
  }

  return {
    nodePageOps,
    plans,
  };
}
