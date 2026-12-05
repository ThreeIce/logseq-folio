import type { BlockEntity, ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';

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
