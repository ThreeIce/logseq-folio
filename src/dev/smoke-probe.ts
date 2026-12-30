import type { BlockEntity, ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import { makeIndexedDbCatalogStoragePort } from '../catalog/storage';
import { Q3_ALL_PAGES_QUERY } from '../logseq/snapshot-parser';

export interface AssumptionProbeResult {
  assumption: string;
  status: 'passed' | 'failed';
  observations: Record<string, unknown>;
  error?: string;
}

export interface Phase0SmokeReport {
  generatedAt: string;
  runId: string;
  isDbGraph: boolean;
  graphInfo: Record<string, unknown> | null;
  derivedGraphKey: string | null;
  results: AssumptionProbeResult[];
}

declare global {
  interface Window {
    __FOLIO_SMOKE_REPORT__?: Phase0SmokeReport;
    __FOLIO_V2_PROBE_REPORT__?: Phase0SmokeReport;
  }
}

const FOLIO_UUID_NAMESPACE = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '');
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function generateUuidV5(name: string, namespace: string = FOLIO_UUID_NAMESPACE): Promise<string> {
  const nsBytes = uuidToBytes(namespace);
  const nameBytes = new TextEncoder().encode(name);
  const input = new Uint8Array(nsBytes.length + nameBytes.length);
  input.set(nsBytes, 0);
  input.set(nameBytes, nsBytes.length);
  const digest = await crypto.subtle.digest('SHA-1', input);
  const hashBytes = new Uint8Array(digest).slice(0, 16);
  hashBytes[6] = ((hashBytes[6] ?? 0) & 0x0f) | 0x50;
  hashBytes[8] = ((hashBytes[8] ?? 0) & 0x3f) | 0x80;
  return bytesToUuid(hashBytes);
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return `${err.name}: ${err.message}`;
  }
  if (err !== null && typeof err === 'object') {
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

async function pullEntityById(sdk: ILSPluginUser, entityId: number): Promise<Record<string, unknown> | null> {
  const rows = await sdk.DB.datascriptQuery<Array<[Record<string, unknown>]>>(
    '[:find (pull ?e [*]) :in $ ?e :where [?e :block/uuid _]]',
    entityId,
  );
  return rows?.[0]?.[0] ?? null;
}

async function runProbe(
  assumption: string,
  fn: () => Promise<Record<string, unknown>>,
): Promise<AssumptionProbeResult> {
  try {
    const observations = await fn();
    return { assumption, status: 'passed', observations };
  } catch (error) {
    return { assumption, status: 'failed', observations: {}, error: formatError(error) };
  }
}

export async function runPhase0SmokeProbe(sdk: ILSPluginUser = logseq): Promise<Phase0SmokeReport> {
  const isDbGraph = Boolean(await sdk.App.checkCurrentIsDbGraph());
  const rawGraph = await sdk.App.getCurrentGraph();
  const graphInfo = rawGraph ? { ...rawGraph } : null;
  const derivedGraphKey = rawGraph ? (rawGraph.url || rawGraph.path || rawGraph.name || null) : null;
  const runId = Date.now().toString(36);

  if (!isDbGraph) {
    const report: Phase0SmokeReport = {
      generatedAt: new Date().toISOString(),
      runId,
      isDbGraph,
      graphInfo,
      derivedGraphKey,
      results: [
        {
          assumption: 'DB_GUARD',
          status: 'failed',
          observations: { isDbGraph, graphInfo },
          error: 'Current graph is not a Logseq DB graph. Aborting smoke probe with zero writes.',
        },
      ],
    };
    console.log('[logseq-folio:smoke-report]', JSON.stringify(report, null, 2));
    if (typeof window !== 'undefined') {
      window.__FOLIO_SMOKE_REPORT__ = report;
    }
    await sdk.UI.showMsg('Logseq Folio Smoke Probe aborted: current graph is not a DB graph.', 'warning');
    return report;
  }

  const results: AssumptionProbeResult[] = [];

  results.push(
    await runProbe('A1', async () => {
      const propKey = `folio-smoke-a1-${runId}`;
      const created = await sdk.Editor.upsertProperty(
        propKey,
        { type: 'default', cardinality: 'one', hide: false, public: true },
        { name: `[FOLIO-SMOKE] Initial Name ${runId}` },
      );
      const getPropInitial = await sdk.Editor.getProperty(propKey);
      const allProps = await sdk.Editor.getAllProperties();
      const matchedInAll = allProps?.find((p) => p.id === created.id || p.ident === getPropInitial?.ident) ?? null;
      const pulledBeforeRename = await pullEntityById(sdk, created.id);

      let renameMethod = 'upsertBlockProperty(:block/title)';
      try {
        await sdk.Editor.upsertBlockProperty(created.id, ':block/title', `[FOLIO-SMOKE] Renamed ${runId}`);
      } catch {
        renameMethod = 'updateBlock';
        await sdk.Editor.updateBlock(created.id, `[FOLIO-SMOKE] Renamed ${runId}`);
      }

      const pulledAfterRename = await pullEntityById(sdk, created.id);
      if (pulledAfterRename?.[':block/title'] !== `[FOLIO-SMOKE] Renamed ${runId}`) {
        renameMethod = 'updateBlock-fallback';
        await sdk.Editor.updateBlock(created.id, `[FOLIO-SMOKE] Renamed ${runId}`);
      }
      const pulledAfterRenameConfirmed = await pullEntityById(sdk, created.id);

      await sdk.Editor.upsertProperty(propKey, { type: 'default', cardinality: 'one', hide: false, public: true });
      const getPropAfterReupsert = await sdk.Editor.getProperty(propKey);
      const pulledAfterReupsert = await pullEntityById(sdk, created.id);

      return {
        propKey,
        upsertReturn: created,
        getPropInitial,
        matchedInAll,
        pulledBeforeRename,
        renameMethod,
        pulledAfterRename: pulledAfterRenameConfirmed,
        getPropAfterReupsert,
        pulledAfterReupsert,
      };
    }),
  );

  results.push(
    await runProbe('A2', async () => {
      const isolatedParentName = `FolioSmokeDocumentNote${runId}`;
      const isolatedChildName = `FolioSmokeReadwiseNote${runId}`;
      const propKey = `folio-smoke-a2-${runId}`;

      const parentTag = await sdk.Editor.createTag(isolatedParentName);
      const childTag = await sdk.Editor.createTag(isolatedChildName);
      const prop = await sdk.Editor.upsertProperty(
        propKey,
        { type: 'default', cardinality: 'one', hide: false, public: true },
      );

      if (!parentTag || !childTag) {
        throw new Error('createTag returned null for isolated test tags');
      }

      const tryStep = async (fn: () => Promise<unknown>): Promise<{ ok: boolean; error?: string }> => {
        try {
          await fn();
          return { ok: true };
        } catch (e) {
          return { ok: false, error: formatError(e) };
        }
      };

      const extendsByUuid1 = await tryStep(() => sdk.Editor.addTagExtends(childTag.uuid, parentTag.uuid));
      const extendsByUuid2 = await tryStep(() => sdk.Editor.addTagExtends(childTag.uuid, parentTag.uuid));
      const extendsByName = !extendsByUuid1.ok
        ? await tryStep(() => sdk.Editor.addTagExtends(childTag.uuid, isolatedParentName))
        : null;

      const addPropByKey1 = await tryStep(() => sdk.Editor.addTagProperty(childTag.uuid, propKey));
      const addPropByKey2 = await tryStep(() => sdk.Editor.addTagProperty(childTag.uuid, propKey));
      const propEntity = await sdk.Editor.getProperty(propKey);
      const addPropByIdent =
        !addPropByKey1.ok && propEntity?.ident
          ? await tryStep(() => sdk.Editor.addTagProperty(childTag.uuid, propEntity.ident!))
          : null;
      const addPropByUuid =
        !addPropByKey1.ok && !addPropByIdent?.ok && propEntity?.uuid
          ? await tryStep(() => sdk.Editor.addTagProperty(childTag.uuid, propEntity.uuid))
          : null;

      const childAfter = await sdk.Editor.getTag(childTag.ident ?? isolatedChildName);
      const pulledChild = await pullEntityById(sdk, childTag.id);
      const pulledParent = await pullEntityById(sdk, parentTag.id);

      return {
        isolatedParentIdent: parentTag.ident ?? null,
        isolatedChildIdent: childTag.ident ?? null,
        extendsByUuid1,
        extendsByUuid2,
        extendsByName,
        addPropByKey1,
        addPropByKey2,
        addPropByIdent,
        addPropByUuid,
        childAfterGetTag: childAfter,
        pulledParent,
        pulledChild,
        propIdent: propEntity?.ident ?? null,
        propCreatedId: prop.id,
      };
    }),
  );

  results.push(
    await runProbe('A3', async () => {
      const jsonObjKey = `folio-smoke-a3-obj-${runId}`;
      const jsonStrKey = `folio-smoke-a3-str-${runId}`;
      const objProp = await sdk.Editor.upsertProperty(jsonObjKey, {
        type: 'json',
        cardinality: 'one',
        hide: true,
        public: false,
      });
      const strProp = await sdk.Editor.upsertProperty(jsonStrKey, {
        type: 'json',
        cardinality: 'one',
        hide: true,
        public: false,
      });
      const objPropEntity = await sdk.Editor.getProperty(jsonObjKey);
      const strPropEntity = await sdk.Editor.getProperty(jsonStrKey);
      const objIdent = objPropEntity?.ident ?? jsonObjKey;
      const strIdent = strPropEntity?.ident ?? jsonStrKey;

      const page = await sdk.Editor.createPage(`[FOLIO-SMOKE] A3 JSON ${runId}`);
      if (!page) {
        throw new Error('createPage returned null in A3');
      }

      const sampleConfig = {
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        features: { importReaderTags: false },
      };

      let objectWriteError: string | null = null;
      try {
        await sdk.Editor.upsertBlockProperty(page.uuid, objIdent, sampleConfig);
      } catch (e) {
        objectWriteError = formatError(e);
      }

      let stringWriteError: string | null = null;
      try {
        await sdk.Editor.upsertBlockProperty(page.uuid, strIdent, JSON.stringify(sampleConfig));
      } catch (e) {
        stringWriteError = formatError(e);
      }

      const pageProps = await sdk.Editor.getPageProperties(page.uuid);
      const pulledPage = await pullEntityById(sdk, page.id);

      return {
        objProp,
        strProp,
        objIdent,
        strIdent,
        objectWriteError,
        stringWriteError,
        getPageProperties: pageProps,
        pulledPageObjValue: pulledPage?.[`:${objIdent}`] ?? pulledPage?.[objIdent] ?? null,
        pulledPageStrValue: pulledPage?.[`:${strIdent}`] ?? pulledPage?.[strIdent] ?? null,
        pulledPage,
      };
    }),
  );

  results.push(
    await runProbe('A4', async () => {
      const dateKey = `folio-smoke-a4-date-${runId}`;
      const dtKey = `folio-smoke-a4-dt-${runId}`;
      await sdk.Editor.upsertProperty(dateKey, { type: 'date', cardinality: 'one', hide: false, public: true });
      await sdk.Editor.upsertProperty(dtKey, { type: 'datetime', cardinality: 'one', hide: false, public: true });
      const dateEntity = await sdk.Editor.getProperty(dateKey);
      const dtEntity = await sdk.Editor.getProperty(dtKey);
      const dateIdent = dateEntity?.ident ?? dateKey;
      const dtIdent = dtEntity?.ident ?? dtKey;

      const journalPage = await sdk.Editor.createJournalPage('2026-12-05');
      const dateCandidates: Array<{ label: string; value: unknown; opts?: { entityId?: boolean } }> = [
        { label: 'isoDate', value: '2026-12-05' },
        { label: 'journalPageIdWithEntityId', value: journalPage?.id ?? null, opts: { entityId: true } },
        { label: 'journalPageTitle', value: journalPage?.title ?? null },
        { label: 'journalDayNumber', value: journalPage?.journalDay ?? 20261205 },
      ];
      const dtCandidates: Record<string, unknown> = {
        epochMs: 1796466030000,
      };

      const dateResults: Record<string, unknown> = {};
      for (const candidate of dateCandidates) {
        const page = await sdk.Editor.createPage(`[FOLIO-SMOKE] A4 Date ${candidate.label} ${runId}`);
        if (!page) continue;
        try {
          await sdk.Editor.upsertBlockProperty(page.uuid, dateIdent, candidate.value, candidate.opts);
          dateResults[candidate.label] = {
            pageProps: await sdk.Editor.getPageProperties(page.uuid),
            pulled: await pullEntityById(sdk, page.id),
          };
        } catch (e) {
          dateResults[candidate.label] = { error: formatError(e) };
        }
      }

      const dtResults: Record<string, unknown> = {};
      for (const [label, value] of Object.entries(dtCandidates)) {
        const page = await sdk.Editor.createPage(`[FOLIO-SMOKE] A4 DT ${label} ${runId}`);
        if (!page) continue;
        try {
          await sdk.Editor.upsertBlockProperty(page.uuid, dtIdent, value);
          dtResults[label] = {
            pageProps: await sdk.Editor.getPageProperties(page.uuid),
            pulled: await pullEntityById(sdk, page.id),
          };
        } catch (e) {
          dtResults[label] = { error: formatError(e) };
        }
      }

      return { dateIdent, dtIdent, dateResults, dtResults };
    }),
  );

  results.push(
    await runProbe('A5', async () => {
      const nodeKey = `folio-smoke-a5-node-${runId}`;
      const nodeProp = await sdk.Editor.upsertProperty(nodeKey, {
        type: 'node',
        cardinality: 'many',
        hide: false,
        public: true,
      });
      await sdk.Editor.upsertBlockProperty(nodeProp.id, ':logseq.property/hide-empty-value', true);
      const nodePropEntity = await sdk.Editor.getProperty(nodeKey);
      const nodeIdent = nodePropEntity?.ident ?? nodeKey;

      const nodeTag = await sdk.Editor.createTag(`FolioSmokeNodeTag${runId}`);
      if (nodeTag && nodePropEntity?.uuid) {
        await sdk.Editor.setPropertyNodeTags(nodePropEntity.uuid, [nodeTag.id]);
      }

      const n1 = await sdk.Editor.createPage(`[FOLIO-SMOKE] A5 N1 ${runId}`);
      const n2 = await sdk.Editor.createPage(`[FOLIO-SMOKE] A5 N2 ${runId}`);
      const target = await sdk.Editor.createPage(`[FOLIO-SMOKE] A5 Target ${runId}`);
      if (!n1 || !n2 || !target) {
        throw new Error('Failed to create pages in A5');
      }

      await sdk.Editor.upsertBlockProperty(target.uuid, nodeIdent, [n1.id, n2.id], {
        entityId: true,
        reset: true,
      });
      const afterFirstWriteProps = await sdk.Editor.getPageProperties(target.uuid);
      const afterFirstWritePulled = await pullEntityById(sdk, target.id);

      await sdk.Editor.upsertBlockProperty(target.uuid, nodeIdent, [n2.id], {
        entityId: true,
        reset: true,
      });
      const afterOverwriteProps = await sdk.Editor.getPageProperties(target.uuid);
      const afterOverwritePulled = await pullEntityById(sdk, target.id);

      const allDbProps = await sdk.DB.datascriptQuery<Array<[Record<string, unknown>]>>(
        '[:find (pull ?p [:db/id :block/ident :block/title :logseq.property/type :db/cardinality]) :where [?t :block/ident :logseq.class/Property] [?p :block/tags ?t]]',
      );
      const aliasPropMatches = (allDbProps ?? [])
        .map((r) => r[0])
        .filter((p) => String(p?.['title'] ?? p?.['ident'] ?? '').toLowerCase().includes('alias'));

      const aliasIdent = String(aliasPropMatches[0]?.['ident'] ?? ':logseq.property/alias');
      const aliasTarget = await sdk.Editor.createPage(`[FOLIO-SMOKE] A5 Alias Target ${runId}`);
      let aliasWriteError: string | null = null;
      if (aliasTarget) {
        try {
          await sdk.Editor.upsertBlockProperty(n1.uuid, aliasIdent, [aliasTarget.id], {
            entityId: true,
            reset: true,
          });
        } catch (e) {
          aliasWriteError = formatError(e);
        }
      }
      const n1AfterAliasPulled = await pullEntityById(sdk, n1.id);

      const allDbClasses = await sdk.DB.datascriptQuery<Array<[Record<string, unknown>]>>(
        '[:find (pull ?c [:db/id :block/ident :block/title]) :where [?t :block/ident :logseq.class/Tag] [?c :block/tags ?t]]',
      );
      const pageClassMatches = (allDbClasses ?? [])
        .map((r) => r[0])
        .filter((c) => String(c?.['title'] ?? c?.['ident'] ?? '').toLowerCase().includes('page'));
      const builtInPageTag = await sdk.Editor.getTag(':logseq.class/Page');
      const pulledNodeProp = await pullEntityById(sdk, nodeProp.id);

      return {
        nodeIdent,
        n1Id: n1.id,
        n2Id: n2.id,
        pulledNodeProp,
        builtInPageTag,
        dbPropsCount: allDbProps?.length ?? 0,
        dbClassesCount: allDbClasses?.length ?? 0,
        pageClassMatches,
        aliasIdentTried: aliasIdent,
        aliasPropMatches,
        aliasWriteError,
        n1AfterAliasPulled,
        afterFirstWriteProps,
        afterFirstWritePulled,
        afterOverwriteProps,
        afterOverwritePulled,
      };
    }),
  );

  results.push(
    await runProbe('A6', async () => {
      const a6Tag = await sdk.Editor.createTag(`FolioSmokeA6Class${runId}`);
      const a6PropKey = `folio-smoke-a6-node-${runId}`;
      await sdk.Editor.upsertProperty(a6PropKey, {
        type: 'node',
        cardinality: 'many',
        hide: false,
        public: true,
      });
      const a6PropEntity = await sdk.Editor.getProperty(a6PropKey);
      if (a6Tag && a6PropEntity?.uuid) {
        await sdk.Editor.setPropertyNodeTags(a6PropEntity.uuid, [a6Tag.id]);
      }
      const a6Ident = a6PropEntity?.ident ?? a6PropKey;

      const aliceTitle = `[FOLIO-SMOKE] Alice ${runId}`;
      const untaggedAlice = await sdk.Editor.createPage(aliceTitle);
      const target = await sdk.Editor.createPage(`[FOLIO-SMOKE] A6 Target ${runId}`);
      if (!untaggedAlice || !target) {
        throw new Error('Failed to create pages in A6');
      }

      let bindError: string | null = null;
      try {
        await sdk.Editor.upsertBlockProperty(target.uuid, a6Ident, [untaggedAlice.id], {
          entityId: true,
          reset: true,
        });
      } catch (e) {
        bindError = formatError(e);
      }

      const alicePulledAfterBind = await pullEntityById(sdk, untaggedAlice.id);
      const targetPropsAfterBind = await sdk.Editor.getPageProperties(target.uuid);
      const secondCreatePage = await sdk.Editor.createPage(aliceTitle);

      return {
        a6TagIdent: a6Tag?.ident ?? null,
        untaggedAliceInitial: { id: untaggedAlice.id, uuid: untaggedAlice.uuid, title: untaggedAlice.title },
        bindError,
        alicePulledAfterBind,
        targetPropsAfterBind,
        secondCreatePageSameTitle: secondCreatePage
          ? { id: secondCreatePage.id, uuid: secondCreatePage.uuid, sameId: secondCreatePage.id === untaggedAlice.id }
          : null,
      };
    }),
  );

  results.push(
    await runProbe('A7', async () => {
      const page = await sdk.Editor.createPage(`[FOLIO-SMOKE] A7 Batch ${runId}`);
      if (!page) {
        throw new Error('createPage returned null in A7');
      }
      const rootBlock = await sdk.Editor.insertBlock(page.uuid, `[FOLIO-SMOKE] A7 Root ${runId}`);
      if (!rootBlock) {
        throw new Error('insertBlock root returned null in A7');
      }

      const batchUuid1 = crypto.randomUUID();
      const childUuid1 = crypto.randomUUID();
      const batchUuid2 = crypto.randomUUID();

      const batchResult = await sdk.Editor.insertBatchBlock(
        rootBlock.uuid,
        [
          {
            content: 'Line 1\nLine 2',
            properties: { id: batchUuid1 },
            children: [
              {
                content: 'Nested Batch Child',
                properties: { id: childUuid1 },
              },
            ],
          },
          {
            content: 'Second Batch Item',
            properties: { id: batchUuid2 },
          },
        ],
        { sibling: false, keepUUID: true },
      );

      const afterBatchTree = await sdk.Editor.getBlock(rootBlock.uuid, { includeChildren: true });
      const b1ByCustomUuid = await sdk.Editor.getBlock(batchUuid1, { includeChildren: true });
      const realB1Uuid =
        b1ByCustomUuid?.uuid ??
        batchResult?.[0]?.uuid ??
        (Array.isArray(afterBatchTree?.children?.[0])
          ? afterBatchTree?.children?.[0][1]
          : afterBatchTree?.children?.[0]?.uuid) ??
        null;

      const localBlock = realB1Uuid
        ? await sdk.Editor.insertBlock(realB1Uuid, '[FOLIO-SMOKE] Local Block', { sibling: false })
        : null;
      const prependedBlock = realB1Uuid
        ? await sdk.Editor.insertBlock(realB1Uuid, '[FOLIO-SMOKE] Prepended Note', {
            sibling: false,
            before: true,
          })
        : null;

      const b1BeforeEmptyUpdate = realB1Uuid
        ? await sdk.Editor.getBlock(realB1Uuid, { includeChildren: true })
        : null;
      if (realB1Uuid) {
        await sdk.Editor.updateBlock(realB1Uuid, '');
      }
      const b1AfterEmptyUpdate = realB1Uuid
        ? await sdk.Editor.getBlock(realB1Uuid, { includeChildren: true })
        : null;

      const summarizeChildren = (blk: BlockEntity | null): Array<{ uuid: string; title: string }> => {
        if (!blk?.children) return [];
        return blk.children.map((c) => {
          if (Array.isArray(c)) {
            return { uuid: c[1], title: '(tuple)' };
          }
          return { uuid: c.uuid, title: c.title };
        });
      };

      return {
        expectedUuids: { batchUuid1, childUuid1, batchUuid2 },
        batchResultShape: (batchResult ?? []).map((b) => ({
          id: b.id,
          uuid: b.uuid,
          title: b.title,
          parentId: b.parent?.id ?? null,
        })),
        b1FoundByCustomUuid: Boolean(b1ByCustomUuid),
        realB1Uuid,
        afterBatchRootChildren: summarizeChildren(afterBatchTree),
        localBlockUuid: localBlock?.uuid ?? null,
        prependedBlockUuid: prependedBlock?.uuid ?? null,
        childrenOrderBeforeEmptyUpdate: summarizeChildren(b1BeforeEmptyUpdate),
        b1AfterEmptyUpdate: b1AfterEmptyUpdate
          ? {
              uuid: b1AfterEmptyUpdate.uuid,
              title: b1AfterEmptyUpdate.title,
              children: summarizeChildren(b1AfterEmptyUpdate),
            }
          : null,
      };
    }),
  );

  results.push(
    await runProbe('A10', async () => {
      const pageUuidV5 = await generateUuidV5(`readwise-reader:doc:folio-smoke-a10-${runId}`);
      const blockUuidV5 = await generateUuidV5(`readwise-reader:highlight:folio-smoke-a10-${runId}`);
      const batchUuidV5 = await generateUuidV5(`readwise-reader:highlight-note:folio-smoke-a10-${runId}`);

      const page: PageEntity | null = await sdk.Editor.createPage(
        `[FOLIO-SMOKE] A10 UUIDv5 ${runId}`,
        undefined,
        { customUUID: pageUuidV5 },
      );
      if (!page) {
        throw new Error('createPage returned null in A10');
      }

      const singleBlock = await sdk.Editor.insertBlock(page.uuid, '[FOLIO-SMOKE] A10 Single Block', {
        customUUID: blockUuidV5,
      });

      const batchBlocks = await sdk.Editor.insertBatchBlock(
        page.uuid,
        [
          {
            content: '[FOLIO-SMOKE] A10 Batch Block',
            properties: { id: batchUuidV5 },
          },
        ],
        { sibling: false, keepUUID: true },
      );

      const batchInsertedUuid = batchBlocks?.[0]?.uuid ?? null;

      await sdk.Editor.removeBlock(blockUuidV5);
      const afterRemoveLookup = await sdk.Editor.getBlock(blockUuidV5);

      let reinsertError: string | null = null;
      let reinsertedBlock: BlockEntity | null = null;
      try {
        reinsertedBlock = await sdk.Editor.insertBlock(page.uuid, '[FOLIO-SMOKE] A10 Reinserted Block', {
          customUUID: blockUuidV5,
        });
      } catch (e) {
        reinsertError = formatError(e);
      }

      const afterReinsertLookup = await sdk.Editor.getBlock(blockUuidV5);

      return {
        expected: { pageUuidV5, blockUuidV5, batchUuidV5 },
        actual: {
          pageUuid: page.uuid,
          pageMatched: page.uuid === pageUuidV5,
          singleBlockUuid: singleBlock?.uuid ?? null,
          singleBlockMatched: singleBlock?.uuid === blockUuidV5,
          batchInsertedUuid,
          batchMatched: batchInsertedUuid === batchUuidV5,
        },
        afterRemoveExists: Boolean(afterRemoveLookup),
        reinsertError,
        reinsertedBlockUuid: reinsertedBlock?.uuid ?? null,
        reinsertedMatchedOriginalUuid: reinsertedBlock?.uuid === blockUuidV5,
        afterReinsertLookupUuid: afterReinsertLookup?.uuid ?? null,
      };
    }),
  );

  const report: Phase0SmokeReport = {
    generatedAt: new Date().toISOString(),
    runId,
    isDbGraph,
    graphInfo,
    derivedGraphKey,
    results,
  };

  const reportJson = JSON.stringify(report, null, 2);
  console.log('[logseq-folio:smoke-report]', reportJson);
  if (typeof window !== 'undefined') {
    window.__FOLIO_SMOKE_REPORT__ = report;
  }

  let reportPageTitle: string | null = null;
  try {
    const pageTitle = `[FOLIO-SMOKE] Report ${runId}`;
    const reportPage = await sdk.Editor.createPage(pageTitle, undefined, { redirect: false });
    if (reportPage) {
      await sdk.Editor.insertBlock(reportPage.uuid, `\`\`\`json\n${reportJson}\n\`\`\``);
      reportPageTitle = pageTitle;
    }
  } catch (error) {
    console.warn('[logseq-folio] failed to write smoke report page:', error);
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.length - passed;
  const where = reportPageTitle ? `Open page "${reportPageTitle}" to copy JSON.` : 'See console [logseq-folio:smoke-report].';
  await sdk.UI.showMsg(
    `Logseq Folio Smoke Probe finished: ${passed}/${results.length} probes executed (${failed} errors). ${where}`,
    failed > 0 ? 'warning' : 'success',
  );

  return report;
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

async function pullBlockWithRefs(
  sdk: ILSPluginUser,
  entityId: number,
): Promise<Record<string, unknown> | null> {
  const rows = await sdk.DB.datascriptQuery<Array<[Record<string, unknown>]>>(
    '[:find (pull ?e [:db/id :block/uuid :block/title :block/content {:block/refs [:db/id :block/uuid :block/title :block/ident]}]) :in $ ?e :where [?e :block/uuid _]]',
    entityId,
  );
  return rows?.[0]?.[0] ?? null;
}

function extractEntityId(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (raw !== null && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const candidate = rec[':db/id'] ?? rec['db/id'] ?? rec['id'];
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  return null;
}

function extractRefIds(pulledBlock: Record<string, unknown> | null): number[] {
  if (!pulledBlock) {
    return [];
  }
  const rawRefs = pulledBlock[':block/refs'] ?? pulledBlock['block/refs'] ?? pulledBlock['refs'];
  if (!Array.isArray(rawRefs)) {
    return [];
  }
  const ids: number[] = [];
  for (const item of rawRefs) {
    const id = extractEntityId(item);
    if (id !== null) {
      ids.push(id);
    }
  }
  return ids;
}

function buildOneMegabyteCatalogPayload(runId: string): {
  payload: string;
  entryCount: number;
  byteLength: number;
} {
  const targetBytes = 1024 * 1024;
  const entries: Array<Record<string, unknown>> = [];
  let index = 0;
  let estimatedBytes = 128;

  while (estimatedBytes < targetBytes) {
    entries.push({
      remoteDocId: `folio-v2-probe-${runId}-doc-${String(index).padStart(5, '0')}`,
      title: `FolioV2Probe-${runId} Catalog Entry ${index} — Duplicate-Safe Import & Local Cache Benchmark`,
      authors: ['Ada Lovelace', 'Alan Turing'],
      publication: 'Folio Probe Journal',
      sourceUrl: `https://example.com/folio-v2-probe/${runId}/articles/${index}`,
      readerUrl: `https://read.readwise.io/read/folio-v2-probe-${runId}-${index}`,
      tags: ['readwise', 'probe', `batch-${index % 10}`],
      category: 'article',
      location: 'later',
      hasHighlight: index % 2 === 0,
      hasDocumentNote: index % 3 === 0,
      savedAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
      sortTimestampMs: 1796688000000 + index,
    });
    estimatedBytes += 430;
    index += 1;
  }

  let payload = JSON.stringify({
    version: 1,
    probeRunId: runId,
    includesPureFeed: false,
    completeness: 'complete',
    entries,
  });
  let byteLength = new TextEncoder().encode(payload).byteLength;

  while (byteLength < targetBytes) {
    entries.push({
      remoteDocId: `folio-v2-probe-${runId}-pad-${String(index).padStart(5, '0')}`,
      title: `FolioV2Probe-${runId} Padding Entry ${index}`,
      authors: ['Padding Author'],
      publication: 'Folio Probe Journal',
      sourceUrl: `https://example.com/folio-v2-probe/${runId}/pad/${index}`,
      readerUrl: `https://read.readwise.io/read/folio-v2-probe-pad-${index}`,
      tags: ['probe'],
      category: 'article',
      location: 'later',
      hasHighlight: false,
      hasDocumentNote: false,
      savedAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
      sortTimestampMs: 1796688000000 + index,
    });
    index += 1;
    payload = JSON.stringify({
      version: 1,
      probeRunId: runId,
      includesPureFeed: false,
      completeness: 'complete',
      entries,
    });
    byteLength = new TextEncoder().encode(payload).byteLength;
  }

  return { payload, entryCount: entries.length, byteLength };
}

export async function runV2ImportContractProbe(
  sdk: ILSPluginUser = logseq,
): Promise<Phase0SmokeReport> {
  const isDbGraph = Boolean(await sdk.App.checkCurrentIsDbGraph());
  const rawGraph = await sdk.App.getCurrentGraph();
  const graphInfo = rawGraph ? { ...rawGraph } : null;
  const derivedGraphKey = rawGraph ? (rawGraph.url || rawGraph.path || rawGraph.name || null) : null;
  const runId = Date.now().toString(36);

  if (!isDbGraph) {
    const report: Phase0SmokeReport = {
      generatedAt: new Date().toISOString(),
      runId,
      isDbGraph,
      graphInfo,
      derivedGraphKey,
      results: [
        {
          assumption: 'DB_GUARD',
          status: 'failed',
          observations: { isDbGraph, graphInfo },
          error: 'Current graph is not a Logseq DB graph. Aborting v2 contract probe with zero writes.',
        },
      ],
    };
    console.log('[logseq-folio:v2-probe-report]', JSON.stringify(report, null, 2));
    if (typeof window !== 'undefined') {
      window.__FOLIO_V2_PROBE_REPORT__ = report;
    }
    await sdk.UI.showMsg(
      'Logseq Folio v2 Contract Probe aborted: current graph is not a DB graph.',
      'warning',
    );
    return report;
  }

  const results: AssumptionProbeResult[] = [];

  results.push(
    await runProbe('A11', async () => {
      const dupTitle = `FolioV2ProbeDup-${runId}`;
      const renamedTitle = `FolioV2Probe-${runId}-A11-Renamed`;
      const uRef = await generateUuidV5(`readwise-reader:v2-probe:a11-ref:${runId}`);

      const pRef = await sdk.Editor.createPage(dupTitle, undefined, {
        redirect: false,
        customUUID: uRef,
      });
      if (!pRef) {
        throw new Error('createPage returned null for P_ref in A11');
      }

      let collidingTag: PageEntity | null = null;
      let collidingTagError: string | null = null;
      try {
        collidingTag = await sdk.Editor.createTag(dupTitle);
      } catch (e) {
        collidingTagError = formatError(e);
      }

      const hostPage = await sdk.Editor.createPage(`FolioV2Probe-${runId}-A11-Host`, undefined, {
        redirect: false,
      });
      if (!hostPage) {
        throw new Error('createPage returned null for A11 host page');
      }

      const candidates = [
        { label: 'uuidPageRef', syntax: `[[${uRef}]]` },
        { label: 'uuidBlockRef', syntax: `((${uRef}))` },
        { label: 'titlePageRef', syntax: `[[${dupTitle}]]` },
      ] as const;

      const insertedBlocks: Array<{ label: string; syntax: string; block: BlockEntity | null }> = [];
      for (const candidate of candidates) {
        const block = await sdk.Editor.insertBlock(hostPage.uuid, candidate.syntax, {
          sibling: false,
        });
        insertedBlocks.push({ label: candidate.label, syntax: candidate.syntax, block });
      }

      const collidingTagId =
        collidingTag !== null && collidingTag.id !== pRef.id ? collidingTag.id : null;

      const evaluateBlocks = async (): Promise<Record<string, unknown>> => {
        const evaluations: Record<string, unknown> = {};
        for (const item of insertedBlocks) {
          if (!item.block) {
            evaluations[item.label] = {
              syntax: item.syntax,
              blockCreated: false,
              refIds: [],
              bindsToPRef: false,
              bindsStrictlyToPRef: false,
              bindsToCollidingTag: false,
            };
            continue;
          }
          const pulled = await pullBlockWithRefs(sdk, item.block.id);
          const fetched = await sdk.Editor.getBlock(item.block.uuid);
          const refIds = extractRefIds(pulled);
          const bindsToPRef = refIds.includes(pRef.id);
          const bindsStrictlyToPRef = refIds.length === 1 && refIds[0] === pRef.id;
          const bindsToCollidingTag = collidingTagId !== null && refIds.includes(collidingTagId);
          evaluations[item.label] = {
            syntax: item.syntax,
            blockId: item.block.id,
            blockUuid: item.block.uuid,
            refIds,
            bindsToPRef,
            bindsStrictlyToPRef,
            bindsToCollidingTag,
            blockTitle: fetched?.title ?? null,
            blockContent: fetched?.content ?? null,
            pulled,
          };
        }
        return evaluations;
      };

      const beforeRename = await evaluateBlocks();

      let renameError: string | null = null;
      try {
        await sdk.Editor.updateBlock(pRef.id, renamedTitle);
      } catch (e) {
        renameError = formatError(e);
      }

      const pRefAfterRename = await pullEntityById(sdk, pRef.id);
      const afterRename = await evaluateBlocks();

      const pickStrictLabels = (evals: Record<string, unknown>): string[] =>
        Object.entries(evals)
          .filter(([, value]) => {
            if (value === null || typeof value !== 'object') return false;
            return (value as Record<string, unknown>)['bindsStrictlyToPRef'] === true;
          })
          .map(([label]) => label);

      return {
        dupTitle,
        renamedTitle,
        uRef,
        pRef: {
          id: pRef.id,
          uuid: pRef.uuid,
          title: pRef.title ?? null,
          uuidMatched: pRef.uuid === uRef,
        },
        collidingTag: collidingTag
          ? {
              id: collidingTag.id,
              uuid: collidingTag.uuid,
              ident: collidingTag.ident ?? null,
              title: collidingTag.title ?? null,
              sameIdAsPRef: collidingTag.id === pRef.id,
            }
          : null,
        collidingTagError,
        beforeRename,
        renameError,
        pRefAfterRename,
        afterRename,
        strictlyBoundToPRefBeforeRename: pickStrictLabels(beforeRename),
        strictlyBoundToPRefAfterRename: pickStrictLabels(afterRename),
      };
    }),
  );

  results.push(
    await runProbe('A12', async () => {
      const apiAvailability = {
        registerSlashCommand: typeof sdk.Editor?.registerSlashCommand === 'function',
        getEditingCursorPosition: typeof sdk.Editor?.getEditingCursorPosition === 'function',
        getEditingBlockContent: typeof sdk.Editor?.getEditingBlockContent === 'function',
        insertAtEditingCursor: typeof sdk.Editor?.insertAtEditingCursor === 'function',
        restoreEditingCursor: typeof sdk.Editor?.restoreEditingCursor === 'function',
        editBlock: typeof sdk.Editor?.editBlock === 'function',
        showMainUI: typeof sdk.showMainUI === 'function',
        hideMainUI: typeof sdk.hideMainUI === 'function',
      };

      const hostPage = await sdk.Editor.createPage(`FolioV2Probe-${runId}-A12-Host`, undefined, {
        redirect: false,
      });
      if (!hostPage) {
        throw new Error('createPage returned null for A12 host page');
      }

      const initialContent = `FolioV2Probe-${runId} cursor-anchor `;
      const tempBlock = await sdk.Editor.insertBlock(hostPage.uuid, initialContent, {
        sibling: false,
      });
      if (!tempBlock) {
        throw new Error('insertBlock returned null for A12 temporary block');
      }

      const bgPropKey = `folio-v2-probe-a12-${runId}`;
      let bgPropIdent = bgPropKey;
      let bgPropSetupError: string | null = null;
      try {
        await sdk.Editor.upsertProperty(bgPropKey, {
          type: 'default',
          cardinality: 'one',
          hide: true,
          public: false,
        });
        const bgPropEntity = await sdk.Editor.getProperty(bgPropKey);
        bgPropIdent = bgPropEntity?.ident ?? bgPropKey;
      } catch (e) {
        bgPropSetupError = formatError(e);
      }

      let editBlockError: string | null = null;
      if (apiAvailability.editBlock) {
        try {
          await sdk.Editor.editBlock(tempBlock.uuid, { pos: initialContent.length });
        } catch (e) {
          editBlockError = formatError(e);
        }
      }

      let cursorBeforeUi: unknown = null;
      let cursorBeforeUiError: string | null = null;
      if (apiAvailability.getEditingCursorPosition) {
        try {
          cursorBeforeUi = await sdk.Editor.getEditingCursorPosition();
        } catch (e) {
          cursorBeforeUiError = formatError(e);
        }
      }

      let editingContentBeforeUi: string | null = null;
      let editingContentBeforeUiError: string | null = null;
      if (apiAvailability.getEditingBlockContent) {
        try {
          editingContentBeforeUi = await sdk.Editor.getEditingBlockContent();
        } catch (e) {
          editingContentBeforeUiError = formatError(e);
        }
      }

      const wasMainUIVisibleBefore = Boolean(sdk.isMainUIVisible);
      let showMainUIError: string | null = null;
      let didShowMainUI = false;
      let bgPage: PageEntity | null = null;
      let bgCreatePageError: string | null = null;
      let bgUpsertPropertyError: string | null = null;
      let hideMainUIError: string | null = null;

      const bgPageUuid = await generateUuidV5(`readwise-reader:v2-probe:a12-bg:${runId}`);
      const bgPageTitle = `FolioV2Probe-${runId}-A12-BgPage`;

      try {
        if (apiAvailability.showMainUI) {
          try {
            sdk.showMainUI({ autoFocus: true });
            didShowMainUI = true;
          } catch (e) {
            showMainUIError = formatError(e);
          }
        }

        try {
          bgPage = await sdk.Editor.createPage(bgPageTitle, undefined, {
            redirect: false,
            customUUID: bgPageUuid,
          });
        } catch (e) {
          bgCreatePageError = formatError(e);
        }

        if (bgPage) {
          try {
            await sdk.Editor.upsertBlockProperty(
              bgPage.uuid,
              bgPropIdent,
              `FolioV2Probe-${runId}-bg-prop`,
            );
          } catch (e) {
            bgUpsertPropertyError = formatError(e);
          }
        }

        if (apiAvailability.hideMainUI) {
          try {
            sdk.hideMainUI({ restoreEditingCursor: true });
            didShowMainUI = false;
          } catch (e) {
            hideMainUIError = formatError(e);
          }
        }
      } finally {
        if (didShowMainUI && !wasMainUIVisibleBefore && apiAvailability.hideMainUI) {
          try {
            sdk.hideMainUI({ restoreEditingCursor: true });
          } catch (e) {
            hideMainUIError ??= formatError(e);
          }
        }
      }

      await new Promise((resolve) => setTimeout(resolve, 100));

      let cursorAfterHideUi: unknown = null;
      let cursorAfterHideUiError: string | null = null;
      if (apiAvailability.getEditingCursorPosition) {
        try {
          cursorAfterHideUi = await sdk.Editor.getEditingCursorPosition();
        } catch (e) {
          cursorAfterHideUiError = formatError(e);
        }
      }

      let editingContentAfterHideUi: string | null = null;
      let editingContentAfterHideUiError: string | null = null;
      if (apiAvailability.getEditingBlockContent) {
        try {
          editingContentAfterHideUi = await sdk.Editor.getEditingBlockContent();
        } catch (e) {
          editingContentAfterHideUiError = formatError(e);
        }
      }

      const insertedToken = `[[${bgPage?.uuid ?? bgPageUuid}]]`;
      let insertAtCursorError: string | null = null;
      if (apiAvailability.insertAtEditingCursor) {
        try {
          await sdk.Editor.insertAtEditingCursor(insertedToken);
        } catch (e) {
          insertAtCursorError = formatError(e);
        }
      }

      let editingContentAfterInsert: string | null = null;
      let editingContentAfterInsertError: string | null = null;
      if (apiAvailability.getEditingBlockContent) {
        try {
          editingContentAfterInsert = await sdk.Editor.getEditingBlockContent();
        } catch (e) {
          editingContentAfterInsertError = formatError(e);
        }
      }

      const readBackBlock = await sdk.Editor.getBlock(tempBlock.uuid);
      const readBackPulled = await pullEntityById(sdk, tempBlock.id);
      const readBackText = readBackBlock?.content ?? readBackBlock?.title ?? '';
      const insertedPresentInBlock = readBackText.includes(insertedToken);

      return {
        apiAvailability,
        tempBlock: {
          id: tempBlock.id,
          uuid: tempBlock.uuid,
          initialContent,
        },
        bgPage: bgPage
          ? {
              id: bgPage.id,
              uuid: bgPage.uuid,
              title: bgPage.title ?? null,
              uuidMatched: bgPage.uuid === bgPageUuid,
            }
          : null,
        bgPropIdent,
        bgPropSetupError,
        editBlockError,
        cursorBeforeUi,
        cursorBeforeUiError,
        editingContentBeforeUi,
        editingContentBeforeUiError,
        showMainUIError,
        bgCreatePageError,
        bgUpsertPropertyError,
        hideMainUIError,
        cursorAfterHideUi,
        cursorAfterHideUiError,
        editingContentAfterHideUi,
        editingContentAfterHideUiError,
        insertedToken,
        insertAtCursorError,
        editingContentAfterInsert,
        editingContentAfterInsertError,
        readBackBlock: readBackBlock
          ? {
              id: readBackBlock.id,
              uuid: readBackBlock.uuid,
              title: readBackBlock.title,
              content: readBackBlock.content ?? null,
            }
          : null,
        readBackPulled,
        insertedPresentInBlock,
      };
    }),
  );

  results.push(
    await runProbe('A13', async () => {
      const storageKey = `FolioV2Probe-${runId}-a13-payload.json`;
      const indexedDbAvailable =
        typeof globalThis.indexedDB !== 'undefined' &&
        globalThis.indexedDB !== null &&
        typeof globalThis.indexedDB.open === 'function';

      if (!indexedDbAvailable) {
        return {
          storageKey,
          indexedDbAvailable,
          error: 'globalThis.indexedDB is unavailable',
        };
      }

      const storage = makeIndexedDbCatalogStoragePort();
      const { payload, entryCount, byteLength } = buildOneMegabyteCatalogPayload(runId);
      let writeMs: number | null = null;
      let readMs: number | null = null;
      let readBackType: string | null = null;
      let readBackCharLength: number | null = null;
      let readBackByteLength: number | null = null;
      let charLengthEqual = false;
      let byteLengthEqual = false;
      let exactStringEqual = false;
      let removeMs: number | null = null;
      let readAfterRemoveReturnedValue = false;
      let cleanupError: string | null = null;

      let wroteItem = false;
      try {
        const writeStart = performance.now();
        await storage.writeText(storageKey, payload);
        writeMs = roundMs(performance.now() - writeStart);
        wroteItem = true;

        const readStart = performance.now();
        const readBackRaw = await storage.readText(storageKey);
        readMs = roundMs(performance.now() - readStart);

        readBackType = readBackRaw === null ? 'null' : typeof readBackRaw;
        if (typeof readBackRaw === 'string') {
          readBackCharLength = readBackRaw.length;
          readBackByteLength = new TextEncoder().encode(readBackRaw).byteLength;
          charLengthEqual = readBackCharLength === payload.length;
          byteLengthEqual = readBackByteLength === byteLength;
          exactStringEqual = readBackRaw === payload;
        }
      } finally {
        if (wroteItem) {
          try {
            const removeStart = performance.now();
            await storage.remove(storageKey);
            removeMs = roundMs(performance.now() - removeStart);
            const afterRemove = await storage.readText(storageKey);
            readAfterRemoveReturnedValue = afterRemove !== null;
          } catch (e) {
            cleanupError = formatError(e);
          }
        }
      }

      return {
        storageKey,
        indexedDbAvailable,
        payloadEntryCount: entryCount,
        payloadCharLength: payload.length,
        payloadByteLength: byteLength,
        writeMs,
        readMs,
        readBackType,
        readBackCharLength,
        readBackByteLength,
        charLengthEqual,
        byteLengthEqual,
        exactStringEqual,
        removeMs,
        readAfterRemoveReturnedValue,
        cleanupVerified: !readAfterRemoveReturnedValue && cleanupError === null,
        cleanupError,
      };
    }),
  );

  results.push(
    await runProbe('A14', async () => {
      const query =
        '[:find (pull ?p [:db/id :block/uuid :block/title {:plugin.property.logseq-folio/source-anchors [:block/title :block/content]}]) :where [?p :plugin.property.logseq-folio/source-anchors _] [?pt :db/ident :logseq.class/Page] [?p :block/tags ?pt]]';
      const startedAt = performance.now();
      const rows = await sdk.DB.datascriptQuery<Array<[Record<string, unknown>]>>(query);
      const latencyMs = roundMs(performance.now() - startedAt);
      const matchedRows = Array.isArray(rows) ? rows : [];
      const samplePages = matchedRows.slice(0, 3).map((row) => {
        const entity = row?.[0] ?? null;
        if (!entity) {
          return null;
        }
        return {
          id: entity[':db/id'] ?? entity['db/id'] ?? entity['id'] ?? null,
          uuid: entity[':block/uuid'] ?? entity['block/uuid'] ?? entity['uuid'] ?? null,
          title: entity[':block/title'] ?? entity['block/title'] ?? entity['title'] ?? null,
          sourceAnchors:
            entity[':plugin.property.logseq-folio/source-anchors'] ??
            entity['plugin.property.logseq-folio/source-anchors'] ??
            null,
        };
      });

      return {
        query,
        latencyMs,
        matchedPageCount: matchedRows.length,
        samplePages,
      };
    }),
  );

  const report: Phase0SmokeReport = {
    generatedAt: new Date().toISOString(),
    runId,
    isDbGraph,
    graphInfo,
    derivedGraphKey,
    results,
  };

  const reportJson = JSON.stringify(report, null, 2);
  console.log('[logseq-folio:v2-probe-report]', reportJson);
  if (typeof window !== 'undefined') {
    window.__FOLIO_V2_PROBE_REPORT__ = report;
  }

  let reportPageTitle: string | null = null;
  try {
    const pageTitle = `FolioV2Probe-${runId}-Report`;
    const reportPage = await sdk.Editor.createPage(pageTitle, undefined, { redirect: false });
    if (reportPage) {
      await sdk.Editor.insertBlock(reportPage.uuid, `\`\`\`json\n${reportJson}\n\`\`\``);
      reportPageTitle = pageTitle;
    }
  } catch (error) {
    console.warn('[logseq-folio] failed to write v2 probe report page:', error);
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.length - passed;
  const where = reportPageTitle
    ? `Open page "${reportPageTitle}" to copy JSON.`
    : 'See console [logseq-folio:v2-probe-report].';
  await sdk.UI.showMsg(
    `Logseq Folio v2 Contract Probe finished: ${passed}/${results.length} probes executed (${failed} errors). ${where}`,
    failed > 0 ? 'warning' : 'success',
  );

  return report;
}

export interface NamespaceCreateAttempt {
  title: string;
  returnedNull: boolean;
  page: Record<string, unknown> | null;
  pulled: Record<string, unknown> | null;
  pullError: string | null;
  error: string | null;
}

export interface NamespaceGetPageAttempt {
  queryTitle: string;
  resolved: boolean;
  page: Record<string, unknown> | null;
  error: string | null;
}

export interface PulledNamespaceEntitySummary {
  id: number;
  uuid: string | null;
  blockTitle: unknown;
  blockName: unknown;
  blockNamespace: unknown;
  dbIdent: unknown;
  blockTags: unknown;
  raw: Record<string, unknown>;
}

export interface V4NamespaceProbeReport {
  generatedAt: string;
  runId: string;
  prefix: string;
  isDbGraph: boolean;
  graphInfo: Record<string, unknown> | null;
  nestedTitle: string;
  fullWidthSlashTitle: string;
  inferredBranch: 'A' | 'B' | 'C' | 'unknown';
  nestedCreate1: NamespaceCreateAttempt;
  fullWidthCreate: NamespaceCreateAttempt;
  nestedCreate2: NamespaceCreateAttempt;
  idempotency: {
    firstId: number | null;
    secondId: number | null;
    firstUuid: string | null;
    secondUuid: string | null;
    sameId: boolean;
    sameUuid: boolean;
    duplicateCreated: boolean;
    matchingLeafCount: number;
  };
  getPageChecks: {
    nested: NamespaceGetPageAttempt;
    fullWidth: NamespaceGetPageAttempt;
    ancestors: Record<string, NamespaceGetPageAttempt>;
  };
  getPagesFromNamespace: {
    supported: boolean;
    pages: Array<Record<string, unknown>>;
    error: string | null;
  };
  ancestorsAutoCreated: Record<
    string,
    {
      foundInGetPage: boolean;
      foundInQ3OrPulled: boolean;
      entityId: number | null;
    }
  >;
  q3Query: string;
  q3TotalPageCount: number;
  q3MatchedPages: Array<Record<string, unknown>>;
  q3Error: string | null;
  downwardNamespaceQueryErrors: string[];
  pulledEntities: PulledNamespaceEntitySummary[];
  error?: string;
}

function summarizePageEntity(page: PageEntity | null | undefined): Record<string, unknown> | null {
  if (!page) {
    return null;
  }
  return {
    id: page.id,
    uuid: page.uuid,
    name: page.name ?? null,
    title: page.title ?? null,
    originalName: page.originalName ?? null,
    namespace: page.namespace ?? null,
    ident: page.ident ?? null,
    type: page.type ?? null,
  };
}

function readPulledField(record: Record<string, unknown>, ...keys: readonly string[]): unknown {
  for (const key of keys) {
    if (key in record && record[key] !== undefined) {
      return record[key];
    }
  }
  return undefined;
}

function stringContainsPrefix(value: unknown, prefix: string): boolean {
  return typeof value === 'string' && value.includes(prefix);
}

function recordMatchesPrefix(record: Record<string, unknown>, prefix: string): boolean {
  return (
    stringContainsPrefix(readPulledField(record, ':block/title', 'block/title', 'title'), prefix) ||
    stringContainsPrefix(readPulledField(record, ':block/name', 'block/name', 'name'), prefix) ||
    stringContainsPrefix(readPulledField(record, ':db/ident', 'db/ident', 'ident'), prefix) ||
    stringContainsPrefix(
      readPulledField(record, ':block/original-name', 'block/original-name', 'originalName'),
      prefix,
    )
  );
}

async function tryCreateNamespacePage(
  sdk: ILSPluginUser,
  title: string,
): Promise<NamespaceCreateAttempt> {
  let created: PageEntity | null = null;
  let error: string | null = null;
  try {
    created = await sdk.Editor.createPage(title, undefined, { redirect: false });
  } catch (err) {
    error = formatError(err);
  }

  let pulled: Record<string, unknown> | null = null;
  let pullError: string | null = null;
  if (created && typeof created.id === 'number') {
    try {
      pulled = await pullEntityById(sdk, created.id);
    } catch (err) {
      pullError = formatError(err);
    }
  }

  return {
    title,
    returnedNull: created === null || created === undefined,
    page: summarizePageEntity(created),
    pulled,
    pullError,
    error,
  };
}

async function tryGetNamespacePage(
  sdk: ILSPluginUser,
  queryTitle: string,
): Promise<NamespaceGetPageAttempt> {
  try {
    const page = await sdk.Editor.getPage(queryTitle);
    return {
      queryTitle,
      resolved: page !== null && page !== undefined,
      page: summarizePageEntity(page),
      error: null,
    };
  } catch (err) {
    return {
      queryTitle,
      resolved: false,
      page: null,
      error: formatError(err),
    };
  }
}

function storeV4NamespaceReport(report: V4NamespaceProbeReport): void {
  (
    globalThis as { __folioLastV4NamespaceProbe?: V4NamespaceProbeReport }
  ).__folioLastV4NamespaceProbe = report;
  console.log('[logseq-folio] v4 namespace probe', JSON.stringify(report));
}

function buildResolvedPath(
  entity: PulledNamespaceEntitySummary,
  byId: ReadonlyMap<number, PulledNamespaceEntitySummary>,
): string | null {
  const seen = new Set<number>();
  const segments: string[] = [];
  let current: PulledNamespaceEntitySummary | undefined = entity;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    const title = current.blockTitle;
    if (typeof title === 'string' && title.length > 0) {
      segments.unshift(title);
    }
    const parentId = extractEntityId(current.blockNamespace);
    current = parentId !== null ? byId.get(parentId) : undefined;
  }
  return segments.length > 0 ? segments.join('/') : null;
}

export async function runV4NamespaceProbe(
  sdk: ILSPluginUser = logseq,
): Promise<V4NamespaceProbeReport> {
  const isDbGraph = Boolean(await sdk.App.checkCurrentIsDbGraph());
  const rawGraph = await sdk.App.getCurrentGraph();
  const graphInfo = rawGraph ? { ...rawGraph } : null;
  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const prefix = `FolioNsProbe${runId}`;
  const nestedTitle = `${prefix}/AI/Agents`;
  const fullWidthSlashTitle = `${prefix}/Design/UI／UX`;
  const ancestorTitles = [prefix, `${prefix}/AI`, `${prefix}/Design`] as const;

  if (!isDbGraph) {
    const abortedReport: V4NamespaceProbeReport = {
      generatedAt: new Date().toISOString(),
      runId,
      prefix,
      isDbGraph,
      graphInfo,
      nestedTitle,
      fullWidthSlashTitle,
      inferredBranch: 'unknown',
      nestedCreate1: {
        title: nestedTitle,
        returnedNull: true,
        page: null,
        pulled: null,
        pullError: null,
        error: 'Aborted: not a DB graph',
      },
      fullWidthCreate: {
        title: fullWidthSlashTitle,
        returnedNull: true,
        page: null,
        pulled: null,
        pullError: null,
        error: 'Aborted: not a DB graph',
      },
      nestedCreate2: {
        title: nestedTitle,
        returnedNull: true,
        page: null,
        pulled: null,
        pullError: null,
        error: 'Aborted: not a DB graph',
      },
      idempotency: {
        firstId: null,
        secondId: null,
        firstUuid: null,
        secondUuid: null,
        sameId: false,
        sameUuid: false,
        duplicateCreated: false,
        matchingLeafCount: 0,
      },
      getPageChecks: {
        nested: { queryTitle: nestedTitle, resolved: false, page: null, error: null },
        fullWidth: { queryTitle: fullWidthSlashTitle, resolved: false, page: null, error: null },
        ancestors: {},
      },
      getPagesFromNamespace: {
        supported: typeof sdk.Editor?.getPagesFromNamespace === 'function',
        pages: [],
        error: null,
      },
      ancestorsAutoCreated: {},
      q3Query: Q3_ALL_PAGES_QUERY,
      q3TotalPageCount: 0,
      q3MatchedPages: [],
      q3Error: null,
      downwardNamespaceQueryErrors: [],
      pulledEntities: [],
      error: 'Current graph is not a Logseq DB graph. Aborting v4 namespace probe with zero writes.',
    };
    storeV4NamespaceReport(abortedReport);
    await sdk.UI.showMsg(
      'Logseq Folio v4 Namespace Probe aborted: current graph is not a DB graph.',
      'warning',
    );
    return abortedReport;
  }

  const nestedCreate1 = await tryCreateNamespacePage(sdk, nestedTitle);
  const fullWidthCreate = await tryCreateNamespacePage(sdk, fullWidthSlashTitle);
  const nestedCreate2 = await tryCreateNamespacePage(sdk, nestedTitle);

  const getPageNested = await tryGetNamespacePage(sdk, nestedTitle);
  const getPageFullWidth = await tryGetNamespacePage(sdk, fullWidthSlashTitle);
  const ancestorGetPageChecks: Record<string, NamespaceGetPageAttempt> = {};
  for (const ancestorTitle of ancestorTitles) {
    ancestorGetPageChecks[ancestorTitle] = await tryGetNamespacePage(sdk, ancestorTitle);
  }

  const getPagesFromNamespaceResult: V4NamespaceProbeReport['getPagesFromNamespace'] = {
    supported: typeof sdk.Editor?.getPagesFromNamespace === 'function',
    pages: [],
    error: null,
  };
  if (getPagesFromNamespaceResult.supported) {
    try {
      const nsPages = await sdk.Editor.getPagesFromNamespace(prefix);
      if (Array.isArray(nsPages)) {
        for (const page of nsPages) {
          const summary = summarizePageEntity(page);
          if (summary) {
            getPagesFromNamespaceResult.pages.push(summary);
          }
        }
      }
    } catch (err) {
      getPagesFromNamespaceResult.error = formatError(err);
    }
  }

  const knownIds = new Set<number>();
  const addKnownId = (raw: unknown): void => {
    const id = extractEntityId(raw);
    if (id !== null) {
      knownIds.add(id);
    }
  };

  addKnownId(nestedCreate1.page);
  addKnownId(fullWidthCreate.page);
  addKnownId(nestedCreate2.page);
  addKnownId(getPageNested.page);
  addKnownId(getPageFullWidth.page);
  for (const attempt of Object.values(ancestorGetPageChecks)) {
    addKnownId(attempt.page);
  }
  for (const page of getPagesFromNamespaceResult.pages) {
    addKnownId(page);
  }

  let q3RawRows: unknown = null;
  let q3Error: string | null = null;
  try {
    q3RawRows = await sdk.DB.datascriptQuery<unknown>(Q3_ALL_PAGES_QUERY);
  } catch (err) {
    q3Error = formatError(err);
  }

  const q3RowRecords: Array<Record<string, unknown>> = [];
  if (Array.isArray(q3RawRows)) {
    for (const row of q3RawRows) {
      const entity = Array.isArray(row) ? row[0] : row;
      if (entity !== null && typeof entity === 'object' && !Array.isArray(entity)) {
        const rec = entity as Record<string, unknown>;
        q3RowRecords.push(rec);
        if (recordMatchesPrefix(rec, prefix)) {
          addKnownId(rec);
        }
      }
    }
  }

  const pulledById = new Map<number, Record<string, unknown>>();
  const downwardQueriedIds = new Set<number>();
  const downwardNamespaceQueryErrors: string[] = [];

  let frontier = Array.from(knownIds);
  while (frontier.length > 0) {
    const nextFrontier: number[] = [];
    for (const id of frontier) {
      if (!pulledById.has(id)) {
        try {
          const pulled = await pullEntityById(sdk, id);
          if (pulled) {
            pulledById.set(id, pulled);
            const parentNsId = extractEntityId(
              readPulledField(pulled, ':block/namespace', 'block/namespace', 'namespace'),
            );
            if (parentNsId !== null && !knownIds.has(parentNsId)) {
              knownIds.add(parentNsId);
              nextFrontier.push(parentNsId);
            }
          }
        } catch (err) {
          downwardNamespaceQueryErrors.push(formatError(err));
        }
      }

      if (!downwardQueriedIds.has(id)) {
        downwardQueriedIds.add(id);
        try {
          const childrenRows = await sdk.DB.datascriptQuery<Array<[Record<string, unknown>]>>(
            '[:find (pull ?p [*]) :in $ ?ns :where [?p :block/namespace ?ns]]',
            id,
          );
          if (Array.isArray(childrenRows)) {
            for (const row of childrenRows) {
              const child = Array.isArray(row) ? row[0] : row;
              if (child !== null && typeof child === 'object' && !Array.isArray(child)) {
                const childRec = child as Record<string, unknown>;
                const childId = extractEntityId(childRec);
                if (childId !== null) {
                  pulledById.set(childId, childRec);
                  if (!knownIds.has(childId)) {
                    knownIds.add(childId);
                    nextFrontier.push(childId);
                  }
                }
              }
            }
          }
        } catch (err) {
          downwardNamespaceQueryErrors.push(formatError(err));
        }
      }
    }
    frontier = nextFrontier;
  }

  const pulledEntities: PulledNamespaceEntitySummary[] = Array.from(pulledById.entries())
    .sort(([a], [b]) => a - b)
    .map(([id, raw]) => ({
      id,
      uuid:
        typeof readPulledField(raw, ':block/uuid', 'block/uuid', 'uuid') === 'string'
          ? String(readPulledField(raw, ':block/uuid', 'block/uuid', 'uuid'))
          : null,
      blockTitle: readPulledField(raw, ':block/title', 'block/title', 'title') ?? null,
      blockName: readPulledField(raw, ':block/name', 'block/name', 'name') ?? null,
      blockNamespace:
        readPulledField(raw, ':block/namespace', 'block/namespace', 'namespace') ?? null,
      dbIdent: readPulledField(raw, ':db/ident', 'db/ident', 'ident') ?? null,
      blockTags: readPulledField(raw, ':block/tags', 'block/tags', 'tags') ?? null,
      raw,
    }));

  const summaryById = new Map<number, PulledNamespaceEntitySummary>(
    pulledEntities.map((entry) => [entry.id, entry]),
  );

  const q3MatchedPages = q3RowRecords.filter((rec) => {
    const id = extractEntityId(rec);
    return (id !== null && knownIds.has(id)) || recordMatchesPrefix(rec, prefix);
  });

  const matchingLeafEntities = pulledEntities.filter((entity) => {
    const resolved = buildResolvedPath(entity, summaryById);
    return entity.blockTitle === nestedTitle || resolved === nestedTitle;
  });

  const firstId = extractEntityId(nestedCreate1.page);
  const secondId = extractEntityId(nestedCreate2.page);
  const firstUuid =
    typeof nestedCreate1.page?.uuid === 'string' ? nestedCreate1.page.uuid : null;
  const secondUuid =
    typeof nestedCreate2.page?.uuid === 'string' ? nestedCreate2.page.uuid : null;
  const sameId = firstId !== null && firstId === secondId;
  const sameUuid = firstUuid !== null && firstUuid === secondUuid;
  const duplicateCreated =
    (firstId !== null && secondId !== null && firstId !== secondId) ||
    matchingLeafEntities.length > 1;

  const ancestorsAutoCreated: V4NamespaceProbeReport['ancestorsAutoCreated'] = {};
  for (const ancestorTitle of ancestorTitles) {
    const getAttempt = ancestorGetPageChecks[ancestorTitle];
    const matchedPulled = pulledEntities.find((entity) => {
      const resolved = buildResolvedPath(entity, summaryById);
      return entity.blockTitle === ancestorTitle || resolved === ancestorTitle;
    });
    const matchedQ3 = q3MatchedPages.find(
      (rec) => readPulledField(rec, ':block/title', 'block/title', 'title') === ancestorTitle,
    );
    const entityId =
      extractEntityId(getAttempt?.page) ??
      matchedPulled?.id ??
      extractEntityId(matchedQ3) ??
      null;
    ancestorsAutoCreated[ancestorTitle] = {
      foundInGetPage: Boolean(getAttempt?.resolved),
      foundInQ3OrPulled: Boolean(matchedPulled || matchedQ3),
      entityId,
    };
  }

  let inferredBranch: V4NamespaceProbeReport['inferredBranch'] = 'unknown';
  const firstPulled = firstId !== null ? summaryById.get(firstId) : undefined;
  if (nestedCreate1.returnedNull || nestedCreate1.error !== null || !firstPulled) {
    inferredBranch = 'C';
  } else if (firstPulled.blockTitle === nestedTitle) {
    inferredBranch = 'A';
  } else if (firstPulled.blockTitle === 'Agents' && firstPulled.blockNamespace !== null) {
    inferredBranch = 'B';
  }

  const report: V4NamespaceProbeReport = {
    generatedAt: new Date().toISOString(),
    runId,
    prefix,
    isDbGraph,
    graphInfo,
    nestedTitle,
    fullWidthSlashTitle,
    inferredBranch,
    nestedCreate1,
    fullWidthCreate,
    nestedCreate2,
    idempotency: {
      firstId,
      secondId,
      firstUuid,
      secondUuid,
      sameId,
      sameUuid,
      duplicateCreated,
      matchingLeafCount: matchingLeafEntities.length,
    },
    getPageChecks: {
      nested: getPageNested,
      fullWidth: getPageFullWidth,
      ancestors: ancestorGetPageChecks,
    },
    getPagesFromNamespace: getPagesFromNamespaceResult,
    ancestorsAutoCreated,
    q3Query: Q3_ALL_PAGES_QUERY,
    q3TotalPageCount: q3RowRecords.length,
    q3MatchedPages,
    q3Error,
    downwardNamespaceQueryErrors,
    pulledEntities,
  };

  storeV4NamespaceReport(report);
  await sdk.UI.showMsg(
    `v4 Namespace Probe (${runId}): branch=${inferredBranch}, nested=${!nestedCreate1.returnedNull}, fullWidth=${!fullWidthCreate.returnedNull}, idempotent=${sameId && sameUuid}, getPage=${getPageNested.resolved}, entities=${pulledEntities.length}`,
    nestedCreate1.error || fullWidthCreate.error || q3Error ? 'warning' : 'success',
  );

  return report;
}
