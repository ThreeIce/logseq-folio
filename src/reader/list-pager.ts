import type { ProgressDescriptor, ReaderListScope } from '../i18n/descriptors';
import type {
  RawReaderItem,
  ReaderHttpClient,
  ReaderListHooks,
  ReaderListParams,
  ReaderLocationFilter,
} from './http-client';

export type { ReaderLocationFilter };

export const FULL_SCAN_NON_FEED_LOCATIONS = [
  'new',
  'later',
  'shortlist',
  'archive',
] as const satisfies readonly ReaderLocationFilter[];

export interface FetchAllListPagesParams {
  readonly client: Pick<ReaderHttpClient, 'listPage'>;
  readonly token: string;
  readonly baseParams: ReaderListParams;
  readonly signal?: AbortSignal;
  readonly onPage?: (items: readonly RawReaderItem[], pageCount: number) => void | Promise<void>;
  readonly onProgress?: (progress: ProgressDescriptor) => void;
  readonly getTotalFetched?: () => number;
}

export interface FetchAllListPagesResult {
  readonly items: readonly RawReaderItem[];
  readonly pageCount: number;
}

export interface FetchItemByIdParams {
  readonly client: Pick<ReaderHttpClient, 'listPage'>;
  readonly token: string;
  readonly id: string;
  readonly signal?: AbortSignal;
  readonly hooks?: ReaderListHooks;
}

export function subtractSeconds(isoTimestamp: string, seconds: number): string {
  const parsedMs = Date.parse(isoTimestamp);
  if (Number.isNaN(parsedMs)) {
    return isoTimestamp;
  }
  return new Date(parsedMs - seconds * 1000).toISOString();
}

export function describeListScope(params: ReaderListParams): ReaderListScope {
  if (params.location) {
    return { kind: 'location', location: params.location };
  }
  if (params.category) {
    return { kind: 'category', category: params.category };
  }
  if (params.updatedAfter) {
    return { kind: 'incremental' };
  }
  return { kind: 'full' };
}

export function createWaitHooks(
  scope: ReaderListScope,
  onProgress?: (progress: ProgressDescriptor) => void,
): ReaderListHooks | undefined {
  if (!onProgress) {
    return undefined;
  }
  return {
    onWait: ({ reason, waitMs, detail }) => {
      const waitSeconds = Math.max(1, Math.ceil(waitMs / 1000));
      if (reason === 'rate_limit') {
        onProgress({ kind: 'wait_rate_limit', scope, waitSeconds });
      } else if (reason === 'retry') {
        const trimmedDetail = detail?.trim();
        onProgress({
          kind: 'wait_retry',
          scope,
          waitSeconds,
          ...(trimmedDetail ? { detail: trimmedDetail } : {}),
        });
      } else {
        onProgress({ kind: 'wait_throttle', scope, waitSeconds });
      }
    },
  };
}

export async function fetchAllListPages(
  params: FetchAllListPagesParams,
): Promise<FetchAllListPagesResult> {
  const { client, token, baseParams, signal, onPage, onProgress, getTotalFetched } = params;
  let cursor: string | undefined = baseParams.pageCursor;
  const seenCursors = new Set<string>();
  const scope = describeListScope(baseParams);
  const hooks = createWaitHooks(scope, onProgress);
  const collected: RawReaderItem[] = [];
  let pageCount = 0;

  while (true) {
    pageCount += 1;
    onProgress?.({
      kind: 'fetching_page',
      scope,
      pageCount,
      totalFetched: getTotalFetched?.() ?? collected.length,
    });
    const page = await client.listPage(
      token,
      cursor ? { ...baseParams, pageCursor: cursor } : baseParams,
      signal,
      hooks,
    );
    collected.push(...page.results);
    await onPage?.(page.results, pageCount);
    onProgress?.({
      kind: 'fetched_page',
      scope,
      pageCount,
      pageSize: page.results.length,
      totalFetched: getTotalFetched?.() ?? collected.length,
    });

    if (!page.nextPageCursor || seenCursors.has(page.nextPageCursor)) {
      break;
    }
    seenCursors.add(page.nextPageCursor);
    cursor = page.nextPageCursor;
  }

  return {
    items: collected,
    pageCount,
  };
}

export async function fetchItemById(
  params: FetchItemByIdParams,
): Promise<readonly RawReaderItem[]> {
  const page = await params.client.listPage(
    params.token,
    { id: params.id },
    params.signal,
    params.hooks,
  );
  return page.results;
}
