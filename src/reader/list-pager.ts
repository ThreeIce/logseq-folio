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
  readonly onProgress?: (detail: string) => void;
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

export function describeListScope(params: ReaderListParams): string {
  if (params.location) {
    return `location=${params.location}`;
  }
  if (params.category) {
    return `category=${params.category}`;
  }
  if (params.updatedAfter) {
    return '增量列表';
  }
  return '全量列表';
}

export function createWaitHooks(
  scopeLabel: string,
  onProgress?: (detail: string) => void,
): ReaderListHooks | undefined {
  if (!onProgress) {
    return undefined;
  }
  return {
    onWait: ({ reason, waitMs, detail }) => {
      const secs = Math.max(1, Math.ceil(waitMs / 1000));
      if (reason === 'rate_limit') {
        onProgress(`${scopeLabel} 触发 Readwise 429 限流，等待 ${secs} 秒后重试...`);
      } else if (reason === 'retry') {
        const trimmedDetail = detail?.trim();
        if (trimmedDetail) {
          onProgress(
            `${scopeLabel} 请求异常（${trimmedDetail.slice(0, 80)}），等待 ${secs} 秒后重试...`,
          );
        } else {
          onProgress(`${scopeLabel} 请求异常，等待 ${secs} 秒后重试...`);
        }
      } else {
        onProgress(`${scopeLabel} 遵循速率限制，等待 ${secs} 秒后继续...`);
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
  const scopeLabel = describeListScope(baseParams);
  const hooks = createWaitHooks(scopeLabel, onProgress);
  const collected: RawReaderItem[] = [];
  let pageCount = 0;

  while (true) {
    pageCount += 1;
    onProgress?.(
      `正在拉取 ${scopeLabel} 第 ${pageCount} 页（累计 ${getTotalFetched?.() ?? collected.length} 条）...`,
    );
    const page = await client.listPage(
      token,
      cursor ? { ...baseParams, pageCursor: cursor } : baseParams,
      signal,
      hooks,
    );
    collected.push(...page.results);
    await onPage?.(page.results, pageCount);
    onProgress?.(
      `已拉取 ${scopeLabel} 第 ${pageCount} 页（本页 ${page.results.length} 条，累计 ${getTotalFetched?.() ?? collected.length} 条）`,
    );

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
