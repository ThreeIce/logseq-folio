import type { ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import { describe, expect, it, vi } from 'vitest';
import {
  type GraphSharedConfigV3,
  createDefaultGraphConfig,
  serializeGraphSharedConfig,
} from '../../src/config/graph-config';
import { INTERNAL_PROPS } from '../../src/domain/schema-specs';
import { getMessages } from '../../src/i18n/dictionary';
import {
  DEFAULT_CONFIG_PAGE_TITLE,
  findConfigPage,
  loadSharedConfig,
  saveSharedConfig,
} from '../../src/logseq/config-page-repo';
import { LogseqSdk } from '../../src/logseq/logseq-sdk';
import { runEffect } from '../helpers/effect-test';

describe('config-page-repo', () => {
  it('finds renamed config page via hidden property and deterministically picks earliest on duplicates', async () => {
    const base = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const config: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          highlight: {
            enabled: false,
            target: { mode: 'existing', ident: ':user.class/CustomHighlight' },
          },
        },
        props: {
          ...base.bindings.props,
          summary: {
            enabled: false,
            target: { mode: 'default', defaultKey: 'summary' },
          },
        },
      },
    };
    const serialized = serializeGraphSharedConfig(config);

    const sdk = {
      DB: {
        datascriptQuery: vi.fn(async () => [
          [
            {
              ':db/id': 20,
              ':block/uuid': 'cfg-later',
              ':block/title': 'Duplicate Config',
              ':block/created-at': 2000,
              [INTERNAL_PROPS.config.ident]: serialized,
            },
          ],
          [
            {
              ':db/id': 10,
              ':block/uuid': 'cfg-renamed',
              ':block/title': 'My Custom Config Title',
              ':block/created-at': 1000,
              [INTERNAL_PROPS.config.ident]: serialized,
            },
          ],
        ]),
      },
    } as unknown as ILSPluginUser;

    const found = await runEffect(findConfigPage(), LogseqSdk.layer(sdk));
    expect(found?.pageUuid).toBe('cfg-renamed');
    expect(found?.title).toBe('My Custom Config Title');

    const loaded = await runEffect(loadSharedConfig(), LogseqSdk.layer(sdk));
    expect(loaded).not.toBeNull();
    expect(loaded?.error).toBeUndefined();
    expect(loaded?.config).toEqual(config);
    expect(loaded?.config?.schemaVersion).toBe(3);
    expect(loaded?.config?.bindings.tags.highlight).toEqual({
      enabled: false,
      target: { mode: 'existing', ident: ':user.class/CustomHighlight' },
    });
    expect(loaded?.config?.bindings.props.summary).toEqual({
      enabled: false,
      target: { mode: 'default', defaultKey: 'summary' },
    });
  });

  it('returns null when missing and { error } when malformed', async () => {
    const emptySdk = {
      DB: { datascriptQuery: vi.fn(async () => []) },
    } as unknown as ILSPluginUser;
    expect(await runEffect(loadSharedConfig(), LogseqSdk.layer(emptySdk))).toBeNull();

    const brokenSdk = {
      DB: {
        datascriptQuery: vi.fn(async () => [
          [
            {
              ':db/id': 11,
              ':block/uuid': 'cfg-broken',
              ':block/title': DEFAULT_CONFIG_PAGE_TITLE,
              [INTERNAL_PROPS.config.ident]: '{invalid json',
            },
          ],
        ]),
      },
    } as unknown as ILSPluginUser;

    const broken = await runEffect(loadSharedConfig(), LogseqSdk.layer(brokenSdk));
    expect(broken).not.toBeNull();
    expect(broken?.error).toBeTruthy();
    expect(broken?.errorKind).toBe('json_decode');
    expect(broken?.config).toBeUndefined();
  });

  it('avoids title collision, inserts notice block, ensures config prop only if missing, and writes JSON string', async () => {
    const upsertProperty = vi.fn(async () => ({ id: 50, ident: INTERNAL_PROPS.config.ident }));
    const createPage = vi.fn(async (title: string) => ({
      id: 60,
      uuid: 'new-cfg-uuid',
      title,
    }) as unknown as PageEntity);
    const insertBlock = vi.fn(async () => ({ id: 61, uuid: 'notice-uuid' }));
    const upsertBlockProperty = vi.fn(async () => undefined);
    const getPage = vi.fn(async (name: string) => {
      if (name === DEFAULT_CONFIG_PAGE_TITLE) {
        return { id: 99, uuid: 'existing-unrelated', title: name } as unknown as PageEntity;
      }
      return null;
    });

    const sdk = {
      DB: { datascriptQuery: vi.fn(async () => []) },
      Editor: {
        getProperty: vi.fn(async () => null),
        upsertProperty,
        getPage,
        createPage,
        insertBlock,
        upsertBlockProperty,
      },
    } as unknown as ILSPluginUser;

    const config = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const saved = await runEffect(saveSharedConfig(config), LogseqSdk.layer(sdk));

    expect(saved.created).toBe(true);
    expect(saved.title).toBe(`${DEFAULT_CONFIG_PAGE_TITLE} (1)`);
    expect(saved.writeCalls).toBe(4);
    expect(upsertProperty).toHaveBeenCalledTimes(1);
    expect(createPage).toHaveBeenCalledWith(`${DEFAULT_CONFIG_PAGE_TITLE} (1)`, undefined, {
      redirect: false,
    });
    expect(insertBlock).toHaveBeenCalledTimes(1);
    expect(insertBlock).toHaveBeenCalledWith(
      'new-cfg-uuid',
      getMessages('en').configPage.noticeText,
      { sibling: false },
    );
    expect(upsertBlockProperty).toHaveBeenCalledWith(
      'new-cfg-uuid',
      INTERNAL_PROPS.config.ident,
      serializeGraphSharedConfig(config),
    );
  });

  it('ignores soft-deleted config pages when finding and saving, while avoiding titles held in recycle bin', async () => {
    const config = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const serialized = serializeGraphSharedConfig(config);
    const queries: string[] = [];

    const createPage = vi.fn(async (title: string) => ({
      id: 70,
      uuid: 'new-active-cfg-uuid',
      title,
    }) as unknown as PageEntity);
    const sdk = {
      DB: {
        datascriptQuery: vi.fn(async (query: string) => {
          queries.push(query);
          return [
            [
              {
                ':db/id': 15,
                ':block/uuid': 'cfg-recycled',
                ':block/title': DEFAULT_CONFIG_PAGE_TITLE,
                ':logseq.property/deleted-at': 1798784992558,
                [INTERNAL_PROPS.config.ident]: serialized,
              },
            ],
          ];
        }),
      },
      Editor: {
        getProperty: vi.fn(async () => ({ id: 50, ident: INTERNAL_PROPS.config.ident })),
        getPage: vi.fn(async (nameOrUuid: string) => {
          if (nameOrUuid === 'cfg-recycled' || nameOrUuid === DEFAULT_CONFIG_PAGE_TITLE) {
            return {
              id: 15,
              uuid: 'cfg-recycled',
              title: DEFAULT_CONFIG_PAGE_TITLE,
              properties: { ':logseq.property/deleted-at': 1798784992558 },
            } as unknown as PageEntity;
          }
          return null;
        }),
        createPage,
        insertBlock: vi.fn(async () => ({ id: 71, uuid: 'notice-uuid' })),
        upsertBlockProperty: vi.fn(async () => undefined),
      },
    } as unknown as ILSPluginUser;

    const found = await runEffect(findConfigPage(), LogseqSdk.layer(sdk));
    expect(found).toBeNull();
    expect(queries[0]).toContain('(not [?p :logseq.property/deleted-at _])');

    const saved = await runEffect(saveSharedConfig(config, 'cfg-recycled'), LogseqSdk.layer(sdk));
    expect(saved.created).toBe(true);
    expect(saved.pageUuid).toBe('new-active-cfg-uuid');
    expect(saved.title).toBe(`${DEFAULT_CONFIG_PAGE_TITLE} (1)`);
    expect(createPage).toHaveBeenCalledWith(`${DEFAULT_CONFIG_PAGE_TITLE} (1)`, undefined, {
      redirect: false,
    });
  });
});
