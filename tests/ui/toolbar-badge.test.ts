import { describe, expect, it } from 'vitest';
import type {
  GraphLifecycleState,
  SourceId,
  SourceLifecycleState,
  UserFacingError,
} from '../../src/domain/types';
import { getMessages } from '../../src/i18n/dictionary';
import { getToolbarBadgeState } from '../../src/ui/bridge';

function makeError(message: string): UserFacingError {
  return {
    code: 'CONFIG_INVALID',
    descriptor: { kind: 'raw', detail: message },
    recoverable: true,
    occurredAt: '2027-01-01T00:00:00.000Z',
  };
}

function makeSources(
  overrides?: Partial<Record<SourceId, SourceLifecycleState>>,
): Readonly<Record<SourceId, SourceLifecycleState>> {
  return {
    'readwise-reader': overrides?.['readwise-reader'] ?? {
      status: 'disconnected',
      reason: 'disabled',
      lastError: null,
    },
    zotero: overrides?.zotero ?? {
      status: 'disconnected',
      reason: 'disabled',
      lastError: null,
    },
  };
}

const graphReady: GraphLifecycleState = {
  status: 'ready',
  graphKey: 'badge-test',
  configPageUuid: 'cfg-badge',
};

describe('getToolbarBadgeState disconnected reasons', () => {
  it('keeps silent schema_uninitialized without lastError free of error dot', () => {
    const en = getMessages('en');
    const idleWithSilentSibling = getToolbarBadgeState(
      graphReady,
      makeSources({
        'readwise-reader': {
          status: 'idle',
          nextPollAt: null,
          lastReport: null,
        },
        zotero: {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        },
      }),
      'en',
    );
    expect(idleWithSilentSibling).toEqual({
      status: 'enabled',
      tooltip: en.toolbar.enabled,
    });

    const bothSilent = getToolbarBadgeState(
      graphReady,
      makeSources({
        'readwise-reader': {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        },
        zotero: {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        },
      }),
      'en',
    );
    expect(bothSilent).toEqual({
      status: 'disabled',
      tooltip: en.toolbar.disabledIdle,
    });
  });

  it('shows error dot when schema_uninitialized has lastError', () => {
    const en = getMessages('en');
    const badge = getToolbarBadgeState(
      graphReady,
      makeSources({
        'readwise-reader': {
          status: 'idle',
          nextPollAt: null,
          lastReport: null,
        },
        zotero: {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: makeError('Zotero schema missing'),
        },
      }),
      'en',
    );
    expect(badge).toEqual({
      status: 'error',
      tooltip: en.toolbar.disabledError,
    });
  });

  it('does not show error dot for disabled sources', () => {
    const en = getMessages('en');
    const badge = getToolbarBadgeState(
      graphReady,
      makeSources({
        'readwise-reader': {
          status: 'disconnected',
          reason: 'disabled',
          lastError: makeError('Invalid credentials saved'),
        },
        zotero: {
          status: 'disconnected',
          reason: 'disabled',
          lastError: null,
        },
      }),
      'en',
    );
    expect(badge).toEqual({
      status: 'disabled',
      tooltip: en.toolbar.disabledIdle,
    });
  });

  it('shows invalid_config error for shared_schema_paused under invalid shared graph', () => {
    const en = getMessages('en');
    const badge = getToolbarBadgeState(
      {
        status: 'invalid_config',
        graphKey: 'badge-test',
        configPageUuid: 'cfg-badge',
        error: makeError('Reference tag missing'),
      },
      makeSources({
        'readwise-reader': {
          status: 'disconnected',
          reason: 'shared_schema_paused',
          lastError: null,
        },
        zotero: {
          status: 'disconnected',
          reason: 'shared_schema_paused',
          lastError: null,
        },
      }),
      'en',
    );
    expect(badge).toEqual({
      status: 'error',
      tooltip: en.toolbar.invalidConfig,
    });
  });

  it('shows error dot for token_invalidated', () => {
    const en = getMessages('en');
    const badge = getToolbarBadgeState(
      graphReady,
      makeSources({
        'readwise-reader': {
          status: 'disconnected',
          reason: 'token_invalidated',
          lastError: makeError('401 Unauthorized'),
        },
        zotero: {
          status: 'idle',
          nextPollAt: null,
          lastReport: null,
        },
      }),
      'en',
    );
    expect(badge).toEqual({
      status: 'error',
      tooltip: en.toolbar.disabledError,
    });
  });
});
