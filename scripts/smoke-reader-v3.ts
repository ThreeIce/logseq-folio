import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { redactError, redactText, redactValue } from '../src/dev/redact';

interface ReaderListItem {
  id: string;
  parent_id?: string | null;
  category?: string;
  location?: string;
  title?: string;
  author?: unknown;
  source_url?: string | null;
  site_name?: string | null;
  summary?: string | null;
  published_date?: unknown;
  saved_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  url?: string | null;
  notes?: unknown;
  tags?: unknown;
  content?: string | null;
  [key: string]: unknown;
}

interface ReaderListResponse {
  count?: number;
  nextPageCursor?: string | null;
  results?: ReaderListItem[];
}

const REPORT_PATH =
  process.env.FOLIO_SMOKE_REPORT_PATH ??
  path.join(os.homedir(), 'Desktop', 'Temp', 'logseq-folio', 'arch-plan', 'smoke-reader-v3-report.json');

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function sanitizeSampleItem(item: ReaderListItem, secrets: readonly string[]): Record<string, unknown> {
  return redactValue(
    {
      id: item.id,
      parent_id: item.parent_id ?? null,
      category: item.category ?? null,
      location: item.location ?? null,
      title: item.title ?? null,
      author: item.author ?? null,
      source_url: item.source_url ?? null,
      site_name: item.site_name ?? null,
      summary: typeof item.summary === 'string' ? item.summary.slice(0, 200) : item.summary ?? null,
      published_date: item.published_date ?? null,
      saved_at: item.saved_at ?? null,
      created_at: item.created_at ?? null,
      updated_at: item.updated_at ?? null,
      url: item.url ?? null,
      notes: typeof item.notes === 'string' ? item.notes.slice(0, 200) : item.notes ?? null,
      tags: item.tags ?? null,
      contentPreview: typeof item.content === 'string' ? item.content.slice(0, 200) : null,
      hasHtmlContentField: 'html_content' in item,
    },
    secrets,
  );
}

async function fetchJsonWithStatus(
  url: string,
  token: string,
): Promise<{ status: number; ok: boolean; body: ReaderListResponse | null; rawError?: string }> {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Token ${token}`,
      Accept: 'application/json',
    },
  });
  const text = await response.text();
  if (!response.ok) {
    return {
      status: response.status,
      ok: false,
      body: null,
      rawError: redactText(text.slice(0, 500), [token]),
    };
  }
  try {
    return {
      status: response.status,
      ok: true,
      body: text.length > 0 ? (JSON.parse(text) as ReaderListResponse) : null,
    };
  } catch (err) {
    return {
      status: response.status,
      ok: false,
      body: null,
      rawError: redactError(err, [token]),
    };
  }
}

async function main(): Promise<void> {
  const token = process.env.READWISE_ACCESS_TOKEN?.trim() ?? '';
  if (!token) {
    console.error(
      'Missing READWISE_ACCESS_TOKEN environment variable. Set READWISE_ACCESS_TOKEN and re-run `pnpm smoke:reader`.',
    );
    process.exitCode = 1;
    return;
  }

  const secrets = [token];

  try {
    const authRes = await fetch('https://readwise.io/api/v2/auth/', {
      method: 'GET',
      headers: { Authorization: `Token ${token}` },
    });

    const listRes = await fetchJsonWithStatus('https://readwise.io/api/v3/list/?withHtmlContent=false', token);
    const items = listRes.body?.results ?? [];

    let highlights = items.filter((item) => item.category === 'highlight');
    const notes = items.filter((item) => item.category === 'note');
    const docs = items.filter((item) => !item.parent_id && item.category !== 'highlight' && item.category !== 'note');

    let fallbackHighlightFetchCount = 0;
    if (highlights.length === 0) {
      const hlRes = await fetchJsonWithStatus(
        'https://readwise.io/api/v3/list/?category=highlight&withHtmlContent=false',
        token,
      );
      highlights = hlRes.body?.results ?? [];
      fallbackHighlightFetchCount = highlights.length;
    }

    const shapeSummary = {
      totalItemsInPage: items.length,
      countField: listRes.body?.count ?? null,
      hasNextPageCursor: Boolean(listRes.body?.nextPageCursor),
      categories: Array.from(new Set(items.map((i) => i.category ?? 'unknown'))),
      tagShapes: Array.from(new Set([...items, ...highlights].map((i) => describeType(i.tags)))),
      publishedDateShapes: Array.from(new Set(docs.map((d) => describeType(d.published_date)))),
      authorShapes: Array.from(new Set(docs.map((d) => describeType(d.author)))),
      notesShapes: Array.from(new Set([...items, ...highlights].map((i) => describeType(i.notes)))),
      highlightCount: highlights.length,
      fallbackHighlightFetchCount,
      standaloneNoteCount: notes.length,
      highlightsWithInlineNotes: highlights.filter((h) => typeof h.notes === 'string' && h.notes.trim().length > 0)
        .length,
    };

    const docWithHighlight =
      highlights.find((h) => typeof h.parent_id === 'string' && h.parent_id.length > 0)?.parent_id ??
      docs[0]?.id ??
      null;

    let a9ById: Record<string, unknown> | null = null;
    let a9ByParentId: Record<string, unknown> | null = null;

    if (docWithHighlight) {
      const byIdRes = await fetchJsonWithStatus(
        `https://readwise.io/api/v3/list/?id=${encodeURIComponent(docWithHighlight)}&withHtmlContent=false`,
        token,
      );
      const byIdItems = byIdRes.body?.results ?? [];
      a9ById = {
        queriedDocId: docWithHighlight,
        status: byIdRes.status,
        ok: byIdRes.ok,
        resultCount: byIdItems.length,
        categories: Array.from(new Set(byIdItems.map((i) => i.category ?? 'unknown'))),
        childHighlightCount: byIdItems.filter((i) => i.category === 'highlight').length,
        error: byIdRes.rawError ?? null,
      };

      const byParentRes = await fetchJsonWithStatus(
        `https://readwise.io/api/v3/list/?parent_id=${encodeURIComponent(docWithHighlight)}&withHtmlContent=false`,
        token,
      );
      const byParentItems = byParentRes.body?.results ?? [];
      a9ByParentId = {
        queriedDocId: docWithHighlight,
        status: byParentRes.status,
        ok: byParentRes.ok,
        resultCount: byParentItems.length,
        categories: Array.from(new Set(byParentItems.map((i) => i.category ?? 'unknown'))),
        childHighlightCount: byParentItems.filter((i) => i.category === 'highlight').length,
        error: byParentRes.rawError ?? null,
      };
    }

    const sanitizedFixtures = [
      ...docs.slice(0, 2),
      ...highlights.slice(0, 2),
      ...notes.slice(0, 2),
    ].map((item) => sanitizeSampleItem(item, secrets));

    const report = redactValue(
      {
        generatedAt: new Date().toISOString(),
        auth: {
          status: authRes.status,
          expected: 204,
          ok: authRes.status === 204,
        },
        a8: {
          listStatus: listRes.status,
          listOk: listRes.ok,
          listError: listRes.rawError ?? null,
          shapeSummary,
          sanitizedFixtures,
        },
        a9: {
          testedDocId: docWithHighlight,
          byId: a9ById,
          byParentId: a9ByParentId,
        },
      },
      secrets,
    );

    await mkdir(path.dirname(REPORT_PATH), { recursive: true });
    await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`Reader v3 smoke report written to ${REPORT_PATH}`);
    console.log(JSON.stringify({ auth: report.auth, a8Summary: report.a8.shapeSummary, a9: report.a9 }, null, 2));
  } catch (error) {
    console.error('Reader v3 smoke probe failed:', redactError(error, secrets));
    process.exitCode = 1;
  }
}

void main();
