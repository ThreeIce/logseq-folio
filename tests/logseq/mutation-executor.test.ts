import type { BlockEntity, IBatchBlock, ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROP_TARGETS, INTERNAL_PROPS, TAG_SPECS } from '../../src/domain/schema-specs';
import type { DocumentMutationPlan, PlannedBlockNode } from '../../src/domain/types';
import { JournalDateResolver } from '../../src/logseq/codecs';
import { LogseqSdk } from '../../src/logseq/logseq-sdk';
import {
  executeDocumentMutationPlan,
  MutationStepError,
  type MutationExecutionContext,
} from '../../src/logseq/mutation-executor';
import { runEffect } from '../helpers/effect-test';

function createContext(batchThreshold?: number): MutationExecutionContext {
  return {
    propTypesByIdent: new Map([
      [DEFAULT_PROP_TARGETS.title.ident, 'default'],
      [DEFAULT_PROP_TARGETS.author.ident, 'node'],
      [DEFAULT_PROP_TARGETS['published-date'].ident, 'date'],
      [DEFAULT_PROP_TARGETS['saved-at'].ident, 'datetime'],
      [DEFAULT_PROP_TARGETS['reader-url'].ident, 'url'],
    ]),
    tagUuidByIdent: new Map([
      [TAG_SPECS.reference.defaultIdent, 'tag-ref-uuid'],
      [TAG_SPECS.highlight.defaultIdent, 'tag-hl-uuid'],
      [':user.class/Author', 'tag-author-uuid'],
    ]),
    journalDates: new JournalDateResolver(),
    ...(batchThreshold !== undefined ? { batchThreshold } : {}),
  };
}

function runPlan(
  sdk: ILSPluginUser,
  plan: DocumentMutationPlan,
  ctx: MutationExecutionContext = createContext(),
) {
  return runEffect(executeDocumentMutationPlan(plan, ctx), LogseqSdk.layer(sdk));
}

function runPlanFailure(
  sdk: ILSPluginUser,
  plan: DocumentMutationPlan,
  ctx: MutationExecutionContext = createContext(),
) {
  return runEffect(Effect.flip(executeDocumentMutationPlan(plan, ctx)), LogseqSdk.layer(sdk));
}

describe('mutation-executor', () => {
  it('executes strictly 0 writes on No-op plan', async () => {
    const createPage = vi.fn();
    const insertBlock = vi.fn();
    const insertBatchBlock = vi.fn();
    const upsertBlockProperty = vi.fn();
    const addBlockTag = vi.fn();
    const updateBlock = vi.fn();
    const removeBlockProperty = vi.fn();

    const sdk = {
      Editor: {
        createPage,
        insertBlock,
        insertBatchBlock,
        upsertBlockProperty,
        addBlockTag,
        updateBlock,
        removeBlockProperty,
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const noOpPlan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-noop',
      docAnchor: 'readwise-reader:doc:doc-noop',
      targetPage: { kind: 'existing', entityId: 1, uuid: 'ref-noop-uuid', title: 'No-op' },
      isNoOp: true,
      ops: [],
      warnings: [],
    };

    const result = await runPlan(sdk, noOpPlan);
    expect(result.isNoOp).toBe(true);
    expect(result.writeCalls).toBe(0);
    expect(createPage).not.toHaveBeenCalled();
    expect(insertBlock).not.toHaveBeenCalled();
    expect(insertBatchBlock).not.toHaveBeenCalled();
    expect(upsertBlockProperty).not.toHaveBeenCalled();
    expect(addBlockTag).not.toHaveBeenCalled();
    expect(updateBlock).not.toHaveBeenCalled();
    expect(removeBlockProperty).not.toHaveBeenCalled();
  });

  it('enforces strict write order on create-reference-page (source-anchors FIRST, sync-fingerprint LAST) with A4/A5 codecs', async () => {
    const callLog: string[] = [];
    let nextId = 100;

    const sdk = {
      Editor: {
        createPage: vi.fn(async (title: string, _props: unknown, opts?: { customUUID?: string }) => {
          nextId += 1;
          callLog.push(`createPage:${title}`);
          return {
            id: nextId,
            uuid: opts?.customUUID ?? `page-uuid-${nextId}`,
            title,
          } as unknown as PageEntity;
        }),
        createJournalPage: vi.fn(async (date: string) => {
          callLog.push(`createJournalPage:${date}`);
          return { id: 901, uuid: `j-${date}`, title: date } as unknown as PageEntity;
        }),
        addBlockTag: vi.fn(async (uuid: string, tagId: string) => {
          callLog.push(`addBlockTag:${uuid}:${tagId}`);
        }),
        upsertBlockProperty: vi.fn(
          async (uuid: string, key: string, value: unknown, opts?: Record<string, unknown>) => {
            callLog.push(`upsertProp:${uuid}:${key}:${JSON.stringify(value)}:${JSON.stringify(opts ?? null)}`);
          },
        ),
      },
    } as unknown as ILSPluginUser;

    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-1',
      docAnchor: 'readwise-reader:doc:doc-1',
      targetPage: { kind: 'created', tempId: 'ref-1', title: 'Notes on the Analytical Engine' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'create-node-page',
          tempId: 'node-author-1',
          title: 'Ada Lovelace',
          tagIdents: [':user.class/Author'],
        },
        {
          kind: 'create-reference-page',
          tempId: 'ref-1',
          customUuid: '11111111-1111-5111-8111-111111111111',
          title: 'Notes on the Analytical Engine',
          sourceAnchor: 'readwise-reader:doc:doc-1',
          tagIdents: [TAG_SPECS.reference.defaultIdent],
          propertyWrites: [
            {
              propIdent: DEFAULT_PROP_TARGETS.title.ident,
              value: 'Notes on the Analytical Engine',
              mode: 'scalar',
            },
            {
              propIdent: DEFAULT_PROP_TARGETS.author.ident,
              value: [],
              mode: 'node-entity-ids',
              nodeRefs: [{ kind: 'temp', tempId: 'node-author-1' }],
              reset: true,
            },
            {
              propIdent: DEFAULT_PROP_TARGETS['published-date'].ident,
              value: '2026-12-05',
              mode: 'scalar',
            },
            {
              propIdent: DEFAULT_PROP_TARGETS['saved-at'].ident,
              value: '2026-12-05T10:20:30.000Z',
              mode: 'scalar',
            },
          ],
          syncFingerprint: 'readwise-reader=v1:abcd1234:1f',
        },
      ],
    };

    const result = await runPlan(sdk, plan);

    expect(result.createdPages).toBe(2);
    expect(result.writeCalls).toBe(11);
    expect(result.writeCalls).toBe(callLog.length);

    const refStartIdx = callLog.indexOf('createPage:Notes on the Analytical Engine');
    const refCalls = callLog.slice(refStartIdx);

    expect(refCalls[0]).toBe('createPage:Notes on the Analytical Engine');
    expect(refCalls[1]).toBe(
      `upsertProp:11111111-1111-5111-8111-111111111111:${INTERNAL_PROPS.sourceAnchors.ident}:["readwise-reader:doc:doc-1"]:null`,
    );
    expect(refCalls[2]).toBe('addBlockTag:11111111-1111-5111-8111-111111111111:tag-ref-uuid');
    expect(refCalls[4]).toBe(
      `upsertProp:11111111-1111-5111-8111-111111111111:${DEFAULT_PROP_TARGETS.author.ident}:[101]:{"entityId":true,"reset":true}`,
    );
    expect(refCalls[5]).toBe('createJournalPage:2026-12-05');
    expect(refCalls[6]).toBe(
      `upsertProp:11111111-1111-5111-8111-111111111111:${DEFAULT_PROP_TARGETS['published-date'].ident}:901:{"entityId":true}`,
    );
    expect(refCalls[7]).toBe(
      `upsertProp:11111111-1111-5111-8111-111111111111:${DEFAULT_PROP_TARGETS['saved-at'].ident}:${Date.parse('2026-12-05T10:20:30.000Z')}:null`,
    );
    expect(refCalls[refCalls.length - 1]).toBe(
      `upsertProp:11111111-1111-5111-8111-111111111111:${INTERNAL_PROPS.syncFingerprint.ident}:"readwise-reader=v1:abcd1234:1f":null`,
    );
  });

  it('does not commit sync-fingerprint if create-reference-page fails mid-way (source-anchors already written)', async () => {
    const writtenKeys: string[] = [];

    const sdk = {
      Editor: {
        createPage: vi.fn(async (_title: string, _props: unknown, opts?: { customUUID?: string }) => ({
          id: 201,
          uuid: opts?.customUUID ?? 'ref-fail-uuid',
        }) as unknown as PageEntity),
        addBlockTag: vi.fn(async () => undefined),
        upsertBlockProperty: vi.fn(async (_uuid: string, key: string) => {
          writtenKeys.push(key);
          if (key === DEFAULT_PROP_TARGETS.title.ident) {
            throw new Error('Simulated DB failure');
          }
        }),
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-fail',
      docAnchor: 'readwise-reader:doc:doc-fail',
      targetPage: { kind: 'created', tempId: 'ref-fail', title: 'Failing Doc' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'create-reference-page',
          tempId: 'ref-fail',
          customUuid: '22222222-2222-5222-8222-222222222222',
          title: 'Failing Doc',
          sourceAnchor: 'readwise-reader:doc:doc-fail',
          tagIdents: [TAG_SPECS.reference.defaultIdent],
          propertyWrites: [
            { propIdent: DEFAULT_PROP_TARGETS.title.ident, value: 'Failing Doc', mode: 'scalar' },
          ],
          syncFingerprint: 'readwise-reader=v1:ffff:1',
        },
      ],
    };

    await expect(runPlan(sdk, plan)).rejects.toThrow(
      'Simulated DB failure',
    );
    expect(writtenKeys).toContain(INTERNAL_PROPS.sourceAnchors.ident);
    expect(writtenKeys).not.toContain(INTERNAL_PROPS.syncFingerprint.ident);
  });

  it('passes before: true and customUUID when inserting Highlight Note at position first (A7 & A10)', async () => {
    const insertBlock = vi.fn(async (_parent: string, content: string, opts?: { customUUID?: string }) => ({
      id: 301,
      uuid: opts?.customUUID ?? 'note-uuid',
      title: content,
    }) as unknown as BlockEntity);
    const upsertBlockProperty = vi.fn(async () => undefined);
    const addBlockTag = vi.fn(async () => undefined);
    const updateBlock = vi.fn(async () => undefined);
    const removeBlockProperty = vi.fn(async () => undefined);

    const sdk = {
      Editor: {
        insertBlock,
        upsertBlockProperty,
        addBlockTag,
        updateBlock,
        removeBlockProperty,
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-2',
      docAnchor: 'readwise-reader:doc:doc-2',
      targetPage: { kind: 'existing', entityId: 200, uuid: 'ref-existing-uuid', title: 'Doc 2' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'insert-block-tree',
          parent: { kind: 'existing', entityId: 250, uuid: 'hl-existing-uuid' },
          position: 'first',
          nodes: [
            {
              tempId: 'hn-1',
              customUuid: '33333333-3333-5333-8333-333333333333',
              title: 'My new note',
              sourceAnchor: 'readwise-reader:highlight-note:hl-1',
              containerRole: null,
              tagIdents: [],
              propertyWrites: [],
              syncFingerprint: 'v1:1111:0',
              children: [],
            },
          ],
        },
        {
          kind: 'update-block-title',
          target: { kind: 'existing', entityId: 251, uuid: 'dn-existing-uuid' },
          title: '',
        },
        {
          kind: 'remove-properties',
          target: { kind: 'existing', entityId: 200, uuid: 'ref-existing-uuid' },
          propIdents: [DEFAULT_PROP_TARGETS.summary.ident],
        },
        {
          kind: 'commit-fingerprint',
          target: { kind: 'existing', entityId: 200, uuid: 'ref-existing-uuid' },
          fingerprint: 'readwise-reader=v1:2222:1',
        },
      ],
    };

    const result = await runPlan(sdk, plan);
    expect(insertBlock).toHaveBeenCalledWith('hl-existing-uuid', 'My new note', {
      customUUID: '33333333-3333-5333-8333-333333333333',
      sibling: false,
      before: true,
    });
    expect(updateBlock).toHaveBeenCalledWith('dn-existing-uuid', '');
    expect(removeBlockProperty).toHaveBeenCalledWith(
      'ref-existing-uuid',
      DEFAULT_PROP_TARGETS.summary.ident,
    );
    expect(result.createdBlocks).toBe(1);
    expect(result.writeCalls).toBe(6);
  });

  it('uses single insertBatchBlock with DFS UUID mapping for >= 10 new Highlights with Highlight Notes while preserving Container UUIDv5', async () => {
    const propOrder: Array<{ uuid: string; key: string }> = [];
    let nextId = 1000;

    const insertBlock = vi.fn(async (_parent: string, content: string, opts?: { customUUID?: string }) => {
      nextId += 1;
      return {
        id: nextId,
        uuid: opts?.customUUID ?? `single-${nextId}`,
        title: content,
      } as unknown as BlockEntity;
    });

    const insertBatchBlock = vi.fn(async (_parent: string, batch: IBatchBlock | IBatchBlock[]) => {
      const list = Array.isArray(batch) ? batch : [batch];
      const flat: BlockEntity[] = [];
      const visit = (items: IBatchBlock[]): void => {
        for (const item of items) {
          nextId += 1;
          flat.push({
            id: nextId,
            uuid: `batch-real-${nextId}`,
            title: item.content,
          } as unknown as BlockEntity);
          if (item.children) {
            visit(item.children);
          }
        }
      };
      visit(list);
      return flat;
    });

    const upsertBlockProperty = vi.fn(async (uuid: string, key: string) => {
      propOrder.push({ uuid, key });
    });
    const addBlockTag = vi.fn(async () => undefined);

    const sdk = {
      Editor: {
        insertBlock,
        insertBatchBlock,
        upsertBlockProperty,
        addBlockTag,
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const highlightNodes: PlannedBlockNode[] = Array.from({ length: 10 }, (_, idx) => ({
      tempId: `hl-${idx}`,
      customUuid: `44444444-4444-5444-8444-0000000000${String(idx).padStart(2, '0')}`,
      title: `Highlight ${idx}`,
      sourceAnchor: `readwise-reader:highlight:h${idx}`,
      containerRole: null,
      tagIdents: [TAG_SPECS.highlight.defaultIdent],
      propertyWrites: [
        {
          propIdent: DEFAULT_PROP_TARGETS['reader-url'].ident,
          value: `https://read.readwise.io/read/h${idx}`,
          mode: 'scalar',
        },
      ],
      syncFingerprint: `v1:hl${idx}:1`,
      children: [
        {
          tempId: `hn-${idx}`,
          customUuid: `55555555-5555-5555-8555-0000000000${String(idx).padStart(2, '0')}`,
          title: `Note ${idx}`,
          sourceAnchor: `readwise-reader:highlight-note:h${idx}`,
          containerRole: null,
          tagIdents: [],
          propertyWrites: [],
          syncFingerprint: `v1:hn${idx}:0`,
          children: [],
        },
      ],
    }));

    const containerNode: PlannedBlockNode = {
      tempId: 'container-hl',
      customUuid: '66666666-6666-5666-8666-666666666666',
      title: 'Highlights',
      sourceAnchor: null,
      containerRole: 'highlights',
      tagIdents: [],
      propertyWrites: [],
      syncFingerprint: null,
      children: highlightNodes,
    };

    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-batch',
      docAnchor: 'readwise-reader:doc:doc-batch',
      targetPage: { kind: 'existing', entityId: 500, uuid: 'ref-batch-uuid', title: 'Doc Batch' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'insert-block-tree',
          parent: { kind: 'existing', entityId: 500, uuid: 'ref-batch-uuid' },
          position: 'last',
          nodes: [containerNode],
        },
      ],
    };

    const result = await runPlan(sdk, plan);

    expect(insertBlock).toHaveBeenCalledTimes(1);
    expect(insertBlock).toHaveBeenCalledWith('ref-batch-uuid', 'Highlights', {
      customUUID: '66666666-6666-5666-8666-666666666666',
      sibling: false,
      before: false,
    });
    expect(insertBatchBlock).toHaveBeenCalledTimes(1);
    expect(result.createdBlocks).toBe(21);

    const hl0Ref = result.resolvedTempRefs.get('hl-0');
    const hn0Ref = result.resolvedTempRefs.get('hn-0');
    expect(hl0Ref?.uuid).toBe('batch-real-1002');
    expect(hn0Ref?.uuid).toBe('batch-real-1003');

    const anchorIndices = propOrder
      .map((entry, idx) => (entry.key === INTERNAL_PROPS.sourceAnchors.ident ? idx : -1))
      .filter((idx) => idx >= 0);
    const fpIndices = propOrder
      .map((entry, idx) => (entry.key === INTERNAL_PROPS.syncFingerprint.ident ? idx : -1))
      .filter((idx) => idx >= 0);

    expect(anchorIndices).toHaveLength(20);
    expect(fpIndices).toHaveLength(20);
    expect(Math.max(...anchorIndices)).toBeLessThan(Math.min(...fpIndices));
  });

  it('aborts create-reference-page before writing properties or tags if createPage returns a UUID in existingPageUuids', async () => {
    const upsertBlockProperty = vi.fn(async () => undefined);
    const addBlockTag = vi.fn(async () => undefined);

    const sdk = {
      Editor: {
        createPage: vi.fn(async (title: string) => ({
          id: 77,
          uuid: 'existing-person-uuid',
          title,
        }) as unknown as PageEntity),
        upsertBlockProperty,
        addBlockTag,
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-hijack-1',
      docAnchor: 'readwise-reader:doc:doc-hijack-1',
      targetPage: { kind: 'created', tempId: 'ref-hijack-1', title: 'AIGC Weekly ＃88' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'create-reference-page',
          tempId: 'ref-hijack-1',
          customUuid: '77777777-7777-5777-8777-777777777777',
          title: 'AIGC Weekly ＃88',
          sourceAnchor: 'readwise-reader:doc:doc-hijack-1',
          tagIdents: [TAG_SPECS.reference.defaultIdent],
          propertyWrites: [
            { propIdent: DEFAULT_PROP_TARGETS.title.ident, value: 'AIGC Weekly #88', mode: 'scalar' },
          ],
          syncFingerprint: 'readwise-reader=v1:aaaa:1',
        },
      ],
    };

    const ctx: MutationExecutionContext = {
      ...createContext(),
      existingPageUuids: new Set(['existing-person-uuid']),
    };

    await expect(runPlan(sdk, plan, ctx)).rejects.toThrow(
      /existing-person-uuid/,
    );
    expect(upsertBlockProperty).not.toHaveBeenCalled();
    expect(addBlockTag).not.toHaveBeenCalled();
  });

  it('aborts create-reference-page before writing properties or tags if createPage returns a UUID already in tempRefs', async () => {
    const upsertBlockProperty = vi.fn(async () => undefined);
    const addBlockTag = vi.fn(async () => undefined);

    const sdk = {
      Editor: {
        createPage: vi
          .fn()
          .mockResolvedValueOnce({
            id: 88,
            uuid: 'batch-person-uuid',
            title: 'AIGC Weekly',
          } as unknown as PageEntity)
          .mockResolvedValueOnce({
            id: 88,
            uuid: 'batch-person-uuid',
            title: 'AIGC Weekly',
          } as unknown as PageEntity),
        upsertBlockProperty,
        addBlockTag,
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-hijack-2',
      docAnchor: 'readwise-reader:doc:doc-hijack-2',
      targetPage: { kind: 'created', tempId: 'ref-hijack-2', title: 'AIGC Weekly #88' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'create-node-page',
          tempId: 'node-author-aigc',
          title: 'AIGC Weekly',
          tagIdents: [':user.class/Author'],
        },
        {
          kind: 'create-reference-page',
          tempId: 'ref-hijack-2',
          customUuid: '88888888-8888-5888-8888-888888888888',
          title: 'AIGC Weekly #88',
          sourceAnchor: 'readwise-reader:doc:doc-hijack-2',
          tagIdents: [TAG_SPECS.reference.defaultIdent],
          propertyWrites: [
            { propIdent: DEFAULT_PROP_TARGETS.title.ident, value: 'AIGC Weekly #88', mode: 'scalar' },
          ],
          syncFingerprint: 'readwise-reader=v1:bbbb:1',
        },
      ],
    };

    await expect(runPlan(sdk, plan)).rejects.toThrow(
      /batch-person-uuid/,
    );
    expect(upsertBlockProperty).not.toHaveBeenCalled();
    expect(addBlockTag).toHaveBeenCalledTimes(1);
    expect(addBlockTag).toHaveBeenCalledWith('batch-person-uuid', 'tag-author-uuid');
  });

  it('wraps failing upsertBlockProperty in MutationStepError with propIdent and truncated valuePreview', async () => {
    const longUrl = `https://example.com/${'a'.repeat(200)}`;
    const sdk = {
      Editor: {
        upsertBlockProperty: vi.fn(async () => {
          throw new Error('DB write failed with invalid data');
        }),
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-prop-err',
      docAnchor: 'readwise-reader:doc:doc-prop-err',
      targetPage: { kind: 'existing', entityId: 900, uuid: 'ref-prop-err-uuid', title: 'Doc Prop Err' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'upsert-properties',
          target: { kind: 'existing', entityId: 900, uuid: 'ref-prop-err-uuid' },
          writes: [
            {
              propIdent: DEFAULT_PROP_TARGETS['source-url'].ident,
              value: longUrl,
              mode: 'scalar',
            },
          ],
        },
      ],
    };

    const err = await runPlanFailure(sdk, plan);

    expect(err).toBeInstanceOf(MutationStepError);
    expect(err._tag).toBe('MutationStepError');
    expect(err.step).toBe(`upsert-property(${DEFAULT_PROP_TARGETS['source-url'].ident})`);
    expect(err.message).toBe(
      `[upsert-property(${DEFAULT_PROP_TARGETS['source-url'].ident})] Error: DB write failed with invalid data`,
    );
    expect(err.detail.propIdent).toBe(DEFAULT_PROP_TARGETS['source-url'].ident);
    expect(typeof err.detail.valuePreview).toBe('string');
    expect((err.detail.valuePreview as string).length).toBeLessThanOrEqual(160);
    expect(err.detail.valuePreview).toBe(`${longUrl.slice(0, 159)}…`);
  });

  it('wraps failing insertBatchBlock in MutationStepError with node count and per-node anchor/titlePreview', async () => {
    const longTitle = `Long highlight ${'x'.repeat(200)}`;
    const sdk = {
      Editor: {
        insertBatchBlock: vi.fn(async () => {
          throw new Error('DB write failed with invalid data');
        }),
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const nodes: PlannedBlockNode[] = [
      {
        tempId: 'hl-0',
        customUuid: '99999999-9999-5999-8999-000000000000',
        title: longTitle,
        sourceAnchor: 'readwise-reader:highlight:h0',
        containerRole: null,
        tagIdents: [],
        propertyWrites: [],
        syncFingerprint: 'v1:h0:0',
        children: [
          {
            tempId: 'hn-0',
            customUuid: '99999999-9999-5999-8999-000000000001',
            title: 'Note for h0',
            sourceAnchor: 'readwise-reader:highlight-note:h0',
            containerRole: null,
            tagIdents: [],
            propertyWrites: [],
            syncFingerprint: 'v1:hn0:0',
            children: [],
          },
        ],
      },
      {
        tempId: 'hl-1',
        customUuid: '99999999-9999-5999-8999-000000000002',
        title: 'Second highlight',
        sourceAnchor: 'readwise-reader:highlight:h1',
        containerRole: null,
        tagIdents: [],
        propertyWrites: [],
        syncFingerprint: 'v1:h1:0',
        children: [],
      },
    ];

    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-batch-err',
      docAnchor: 'readwise-reader:doc:doc-batch-err',
      targetPage: { kind: 'existing', entityId: 901, uuid: 'ref-batch-err-uuid', title: 'Doc Batch Err' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'insert-block-tree',
          parent: { kind: 'existing', entityId: 901, uuid: 'container-err-uuid' },
          position: 'last',
          nodes,
        },
      ],
    };

    const err = await runPlanFailure(sdk, plan, createContext(2));

    expect(err).toBeInstanceOf(MutationStepError);
    expect(err._tag).toBe('MutationStepError');
    expect(err.step).toBe('insert-batch-block(3 nodes)');
    expect(err.message).toBe(
      '[insert-batch-block(3 nodes)] Error: DB write failed with invalid data',
    );
    expect(err.detail.nodes).toEqual([
      {
        anchor: 'readwise-reader:highlight:h0',
        titlePreview: `${longTitle.slice(0, 159)}…`,
      },
      {
        anchor: 'readwise-reader:highlight-note:h0',
        titlePreview: 'Note for h0',
      },
      {
        anchor: 'readwise-reader:highlight:h1',
        titlePreview: 'Second highlight',
      },
    ]);
  });

  it('wraps failing single insertBlock in MutationStepError with anchor and titlePreview', async () => {
    const sdk = {
      Editor: {
        insertBlock: vi.fn(async () => {
          throw new Error('Page name can\'t include "/".');
        }),
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-single-err',
      docAnchor: 'readwise-reader:doc:doc-single-err',
      targetPage: { kind: 'existing', entityId: 902, uuid: 'ref-single-err-uuid', title: 'Doc Single Err' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'insert-block-tree',
          parent: { kind: 'existing', entityId: 902, uuid: 'container-single-err-uuid' },
          position: 'last',
          nodes: [
            {
              tempId: 'hl-single',
              customUuid: 'aaaaaaaa-aaaa-5aaa-8aaa-000000000001',
              title: 'Quote mentioning [[foo/bar]]',
              sourceAnchor: 'readwise-reader:highlight:abc',
              containerRole: null,
              tagIdents: [],
              propertyWrites: [],
              syncFingerprint: 'v1:abc:0',
              children: [],
            },
          ],
        },
      ],
    };

    const err = await runPlanFailure(sdk, plan);

    expect(err).toBeInstanceOf(MutationStepError);
    expect(err._tag).toBe('MutationStepError');
    expect(err.step).toBe('insert-block(readwise-reader:highlight:abc)');
    expect(err.message).toBe(
      '[insert-block(readwise-reader:highlight:abc)] Error: Page name can\'t include "/".',
    );
    expect(err.detail.anchor).toBe('readwise-reader:highlight:abc');
    expect(err.detail.titlePreview).toBe('Quote mentioning [[foo/bar]]');
  });

  it('performs 0 addBlockTag calls on create-reference-page and insert-block-tree when tagIdents is empty', async () => {
    let nextId = 600;
    const addBlockTag = vi.fn(async () => undefined);
    const upsertBlockProperty = vi.fn(async () => undefined);
    const createPage = vi.fn(async (title: string, _props?: unknown, opts?: { customUUID?: string }) => {
      nextId += 1;
      return { id: nextId, uuid: opts?.customUUID ?? `page-uuid-${nextId}`, title } as unknown as PageEntity;
    });
    const insertBlock = vi.fn(async (_parent: string, content: string, opts?: { customUUID?: string }) => {
      nextId += 1;
      return { id: nextId, uuid: opts?.customUUID ?? `blk-uuid-${nextId}`, title: content } as unknown as BlockEntity;
    });

    const sdk = {
      Editor: {
        createPage,
        insertBlock,
        addBlockTag,
        upsertBlockProperty,
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-tagless',
      docAnchor: 'readwise-reader:doc:doc-tagless',
      targetPage: { kind: 'created', tempId: 'ref-tagless', title: 'Tagless Ref' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'create-reference-page',
          tempId: 'ref-tagless',
          customUuid: 'bbbbbbbb-bbbb-5bbb-8bbb-000000000001',
          title: 'Tagless Ref',
          sourceAnchor: 'readwise-reader:doc:doc-tagless',
          tagIdents: [],
          propertyWrites: [
            { propIdent: DEFAULT_PROP_TARGETS.title.ident, value: 'Tagless Ref', mode: 'scalar' },
          ],
          syncFingerprint: 'readwise-reader=v1:1234567890abcdef:1',
        },
        {
          kind: 'insert-block-tree',
          parent: { kind: 'temp', tempId: 'ref-tagless' },
          position: 'last',
          nodes: [
            {
              tempId: 'hl-tagless',
              customUuid: 'bbbbbbbb-bbbb-5bbb-8bbb-000000000002',
              title: 'Highlight body',
              sourceAnchor: 'readwise-reader:highlight:hl-tagless',
              containerRole: null,
              tagIdents: [],
              propertyWrites: [
                {
                  propIdent: DEFAULT_PROP_TARGETS['reader-url'].ident,
                  value: 'https://read.readwise.io/read/hl-tagless',
                  mode: 'scalar',
                },
              ],
              syncFingerprint: 'v1:1234567890abcdef:2',
              children: [],
            },
          ],
        },
      ],
    };

    const result = await runPlan(sdk, plan);
    expect(result.isNoOp).toBe(false);
    expect(result.createdPages).toBe(1);
    expect(result.createdBlocks).toBe(1);
    expect(addBlockTag).not.toHaveBeenCalled();
    expect(upsertBlockProperty).toHaveBeenCalledWith(
      'bbbbbbbb-bbbb-5bbb-8bbb-000000000001',
      DEFAULT_PROP_TARGETS.title.ident,
      'Tagless Ref',
    );
    expect(upsertBlockProperty).toHaveBeenCalledWith(
      'bbbbbbbb-bbbb-5bbb-8bbb-000000000002',
      DEFAULT_PROP_TARGETS['reader-url'].ident,
      'https://read.readwise.io/read/hl-tagless',
    );
  });

  it('aborts cleanly before executing further ops when fiber is interrupted mid-plan', async () => {
    const firstStepStarted = Deferred.makeUnsafe<void>();
    const releaseFirstStep = Deferred.makeUnsafe<void>();
    const createPage = vi.fn(async () => {
      Deferred.doneUnsafe(firstStepStarted, Exit.void);
      await Effect.runPromise(Deferred.await(releaseFirstStep));
      return { id: 401, uuid: 'node-page-uuid-401' };
    });
    const addBlockTag = vi.fn(async () => undefined);
    const sdk = {
      Editor: {
        createPage,
        addBlockTag,
        upsertBlockProperty: vi.fn(async () => undefined),
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-abort-mid',
      docAnchor: 'readwise-reader:doc:doc-abort-mid',
      targetPage: { kind: 'created', tempId: 'ref-page:1', title: 'Should Not Be Created' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'create-node-page',
          tempId: 'node-page:1',
          title: 'Author Abort',
          tagIdents: [],
        },
        {
          kind: 'create-reference-page',
          tempId: 'ref-page:1',
          customUuid: 'bbbbbbbb-bbbb-5bbb-8bbb-000000000001',
          title: 'Should Not Be Created',
          sourceAnchor: 'readwise-reader:doc:doc-abort-mid',
          tagIdents: [TAG_SPECS.reference.defaultIdent],
          propertyWrites: [],
          syncFingerprint: 'readwise-reader=v1:0000000000000000:0',
        },
      ],
    };

    const exit = await runEffect(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          executeDocumentMutationPlan(plan, createContext()),
        );
        yield* Deferred.await(firstStepStarted);
        yield* Fiber.interrupt(fiber);
        yield* Deferred.succeed(releaseFirstStep, undefined);
        return yield* Fiber.await(fiber);
      }),
      LogseqSdk.layer(sdk),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(createPage).toHaveBeenCalledTimes(1);
    expect(addBlockTag).not.toHaveBeenCalled();
  });

  it('does not mutate tags on create-node-page when createPage resolves to an already-known page UUID', async () => {
    const createPage = vi.fn(async () => ({ id: 500, uuid: 'existing-ref-page-uuid' }));
    const addBlockTag = vi.fn(async () => undefined);
    const sdk = {
      Editor: {
        createPage,
        addBlockTag,
        upsertBlockProperty: vi.fn(async () => undefined),
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const sharedTempRefs = new Map([
      ['ref-page:earlier', { entityId: 500, uuid: 'existing-ref-page-uuid' }],
    ]);
    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-tag-collision',
      docAnchor: 'readwise-reader:doc:doc-tag-collision',
      targetPage: { kind: 'existing', entityId: 500, uuid: 'existing-ref-page-uuid', title: 'Collision' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'create-node-page',
          tempId: 'node-page:1',
          title: 'Rust',
          tagIdents: [':user.class/Topic'],
        },
      ],
    };

    const result = await runPlan(sdk, plan, {
      ...createContext(),
      sharedTempRefs,
    });

    expect(createPage).toHaveBeenCalledTimes(1);
    expect(addBlockTag).not.toHaveBeenCalled();
    expect(result.createdPages).toBe(0);
    expect(result.resolvedTempRefs.get('node-page:1')).toEqual({
      entityId: 500,
      uuid: 'existing-ref-page-uuid',
      alreadyKnown: true,
    });
  });

  it('attaches all deduplicated tagIdents on create-node-page and deduplicates resolved entityIds on node-entity-ids writes', async () => {
    let nextId = 700;
    const createPage = vi.fn(async (title: string) => {
      nextId += 1;
      return { id: nextId, uuid: `node-uuid-${nextId}`, title } as unknown as PageEntity;
    });
    const addBlockTag = vi.fn(async () => undefined);
    const upsertBlockProperty = vi.fn(async () => undefined);
    const sdk = {
      Editor: {
        createPage,
        addBlockTag,
        upsertBlockProperty,
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const plan: DocumentMutationPlan = {
      sourceId: 'zotero',
      remoteDocId: 'DOC1',
      docAnchor: 'zotero:doc:DOC1',
      targetPage: { kind: 'existing', entityId: 900, uuid: 'ref-zot-uuid', title: 'Zotero Item' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'create-node-page',
          tempId: 'node-ai',
          title: 'AI',
          tagIdents: [':user.class/Topic', ':user.class/Folder', ':user.class/Topic'],
        },
        {
          kind: 'upsert-properties',
          target: { kind: 'existing', entityId: 900, uuid: 'ref-zot-uuid' },
          writes: [
            {
              propIdent: DEFAULT_PROP_TARGETS.tags.ident,
              value: [],
              mode: 'node-entity-ids',
              nodeRefs: [
                { kind: 'temp', tempId: 'node-ai' },
                { kind: 'existing', entityId: 42, uuid: 'tag-42' },
                { kind: 'temp', tempId: 'node-ai' },
                { kind: 'existing', entityId: 42, uuid: 'tag-42' },
              ],
              reset: true,
            },
          ],
        },
      ],
    };

    const result = await runPlan(sdk, plan);
    expect(result.createdPages).toBe(1);
    expect(addBlockTag).toHaveBeenCalledTimes(2);
    expect(addBlockTag).toHaveBeenNthCalledWith(1, 'node-uuid-701', ':user.class/Topic');
    expect(addBlockTag).toHaveBeenNthCalledWith(2, 'node-uuid-701', ':user.class/Folder');
    expect(upsertBlockProperty).toHaveBeenCalledWith(
      'ref-zot-uuid',
      DEFAULT_PROP_TARGETS.tags.ident,
      [701, 42],
      { entityId: true, reset: true },
    );
  });

  it('writes sync-baseline after public props and before sync-fingerprint on create-reference-page and PlannedBlockNode (single & batch)', async () => {
    const callLog: string[] = [];
    let nextId = 200;

    const sdk = {
      Editor: {
        createPage: vi.fn(async (title: string, _props: unknown, opts?: { customUUID?: string }) => {
          nextId += 1;
          callLog.push(`createPage:${title}`);
          return {
            id: nextId,
            uuid: opts?.customUUID ?? `uuid-${title.toLowerCase()}-${nextId}`,
            title,
          } as unknown as PageEntity;
        }),
        insertBlock: vi.fn(async (_parent: string, content: string, opts?: { customUUID?: string }) => {
          nextId += 1;
          callLog.push(`insertBlock:${content}`);
          return {
            id: nextId,
            uuid: opts?.customUUID ?? `blk-uuid-${nextId}`,
            title: content,
          } as unknown as BlockEntity;
        }),
        insertBatchBlock: vi.fn(async (_parent: string, batch: IBatchBlock | IBatchBlock[]) => {
          const list = Array.isArray(batch) ? batch : [batch];
          return list.map((item) => {
            nextId += 1;
            return {
              id: nextId,
              uuid: `batch-blk-${nextId}`,
              title: item.content,
            } as unknown as BlockEntity;
          });
        }),
        addBlockTag: vi.fn(async () => undefined),
        upsertBlockProperty: vi.fn(
          async (uuid: string, key: string, value: unknown, opts?: Record<string, unknown>) => {
            callLog.push(`upsert:${uuid}:${key}:${JSON.stringify(value)}:${JSON.stringify(opts ?? null)}`);
          },
        ),
        removeBlockProperty: vi.fn(async (uuid: string, key: string) => {
          callLog.push(`remove:${uuid}:${key}`);
        }),
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-bl',
      docAnchor: 'readwise-reader:doc:doc-bl',
      targetPage: { kind: 'created', tempId: 'ref-bl', title: 'Baseline Doc' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'create-node-page',
          tempId: 'node-author',
          title: 'AuthorA',
          tagIdents: [],
        },
        {
          kind: 'create-reference-page',
          tempId: 'ref-bl',
          customUuid: 'bbbbbbbb-bbbb-5bbb-8bbb-000000000001',
          title: 'Baseline Doc',
          sourceAnchor: 'readwise-reader:doc:doc-bl',
          tagIdents: [],
          propertyWrites: [
            {
              propIdent: DEFAULT_PROP_TARGETS.author.ident,
              value: [],
              mode: 'node-entity-ids',
              nodeRefs: [{ kind: 'temp', tempId: 'node-author' }],
              reset: true,
            },
            {
              propIdent: ':user.property/scalar-many',
              value: ['alpha', 'beta'],
              mode: 'scalar',
              reset: true,
            },
          ],
          syncBaseline: {
            sourceId: 'readwise-reader',
            existingRaw: null,
            activeMultiValuePropIdents: new Set([
              DEFAULT_PROP_TARGETS.author.ident,
              ':user.property/scalar-many',
            ]),
            entriesByPropIdent: new Map([
              [
                DEFAULT_PROP_TARGETS.author.ident,
                [{ kind: 'node-ref', ref: { kind: 'temp', tempId: 'node-author' } }],
              ],
              [
                ':user.property/scalar-many',
                [
                  { kind: 'literal', value: 'alpha' },
                  { kind: 'literal', value: 'beta' },
                ],
              ],
            ]),
          },
          syncFingerprint: 'readwise-reader=v2:1111222233334444:2',
        },
        {
          kind: 'insert-block-tree',
          parent: { kind: 'temp', tempId: 'ref-bl' },
          position: 'last',
          nodes: [
            {
              tempId: 'hl-single-bl',
              customUuid: 'bbbbbbbb-bbbb-5bbb-8bbb-000000000002',
              title: 'Tagged HL',
              sourceAnchor: 'readwise-reader:highlight:hl-bl-1',
              containerRole: null,
              tagIdents: [],
              propertyWrites: [
                {
                  propIdent: DEFAULT_PROP_TARGETS.tags.ident,
                  value: [],
                  mode: 'node-entity-ids',
                  nodeRefs: [{ kind: 'existing', entityId: 50, uuid: 'TAG-UUID-50' }],
                  reset: true,
                },
              ],
              syncBaseline: {
                sourceId: 'readwise-reader',
                existingRaw: null,
                activeMultiValuePropIdents: new Set([DEFAULT_PROP_TARGETS.tags.ident]),
                entriesByPropIdent: new Map([
                  [
                    DEFAULT_PROP_TARGETS.tags.ident,
                    [{ kind: 'node-ref', ref: { kind: 'existing', entityId: 50, uuid: 'TAG-UUID-50' } }],
                  ],
                ]),
              },
              syncFingerprint: 'v2:aaaa1111bbbb2222:400',
              children: [],
            },
          ],
        },
      ],
    };

    await runPlan(sdk, plan);

    const refPropIdx = callLog.findIndex((entry) =>
      entry.includes(':user.property/scalar-many:["alpha","beta"]:{"reset":true}'),
    );
    const refBaselineIdx = callLog.findIndex((entry) =>
      entry.includes(`bbbbbbbb-bbbb-5bbb-8bbb-000000000001:${INTERNAL_PROPS.syncBaseline.ident}`),
    );
    const refFpIdx = callLog.findIndex((entry) =>
      entry.includes(`bbbbbbbb-bbbb-5bbb-8bbb-000000000001:${INTERNAL_PROPS.syncFingerprint.ident}`),
    );
    expect(refPropIdx).toBeGreaterThan(-1);
    expect(refBaselineIdx).toBeGreaterThan(refPropIdx);
    expect(refFpIdx).toBeGreaterThan(refBaselineIdx);
    expect(callLog[refBaselineIdx]).toContain('uuid-authora-201');
    expect(callLog[refBaselineIdx]).toContain('alpha');

    const hlBaselineIdx = callLog.findIndex((entry) =>
      entry.includes(`bbbbbbbb-bbbb-5bbb-8bbb-000000000002:${INTERNAL_PROPS.syncBaseline.ident}`),
    );
    const hlFpIdx = callLog.findIndex((entry) =>
      entry.includes(`bbbbbbbb-bbbb-5bbb-8bbb-000000000002:${INTERNAL_PROPS.syncFingerprint.ident}`),
    );
    expect(hlBaselineIdx).toBeGreaterThan(-1);
    expect(hlFpIdx).toBeGreaterThan(hlBaselineIdx);
    expect(callLog[hlBaselineIdx]).toContain('tag-uuid-50');
  });

  it('handles commit-sync-baseline upsert, remove when emptied, and 0-write skip when unchanged', async () => {
    const upsertBlockProperty = vi.fn(async () => undefined);
    const removeBlockProperty = vi.fn(async () => undefined);
    const sdk = {
      Editor: {
        upsertBlockProperty,
        removeBlockProperty,
        createJournalPage: vi.fn(),
      },
    } as unknown as ILSPluginUser;

    const removePlan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-rm-bl',
      docAnchor: 'readwise-reader:doc:doc-rm-bl',
      targetPage: { kind: 'existing', entityId: 10, uuid: 'page-10', title: 'Page 10' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'commit-sync-baseline',
          target: { kind: 'existing', entityId: 10, uuid: 'page-10' },
          update: {
            sourceId: 'readwise-reader',
            existingRaw: {
              v: 1,
              sources: {
                'readwise-reader': { [DEFAULT_PROP_TARGETS.tags.ident]: ['tag-1'] },
              },
            },
            activeMultiValuePropIdents: new Set([DEFAULT_PROP_TARGETS.tags.ident]),
            entriesByPropIdent: new Map(),
          },
        },
        {
          kind: 'commit-sync-baseline',
          target: { kind: 'existing', entityId: 11, uuid: 'page-11' },
          update: {
            sourceId: 'readwise-reader',
            existingRaw: {
              v: 1,
              sources: {
                'readwise-reader': { [DEFAULT_PROP_TARGETS.tags.ident]: ['tag-1'] },
              },
            },
            activeMultiValuePropIdents: new Set([DEFAULT_PROP_TARGETS.tags.ident]),
            entriesByPropIdent: new Map([
              [
                DEFAULT_PROP_TARGETS.tags.ident,
                [{ kind: 'node-ref', ref: { kind: 'existing', entityId: 1, uuid: 'tag-1' } }],
              ],
            ]),
          },
        },
      ],
    };

    const res = await runPlan(sdk, removePlan);
    expect(removeBlockProperty).toHaveBeenCalledTimes(1);
    expect(removeBlockProperty).toHaveBeenCalledWith('page-10', INTERNAL_PROPS.syncBaseline.ident);
    expect(upsertBlockProperty).not.toHaveBeenCalled();
    expect(res.writeCalls).toBe(1);
  });
});
