import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { build } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { redactError, redactText, redactValue } from '../src/dev/redact';

vi.mock('@logseq/libs', () => ({}));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

describe('redact helpers', () => {
  it('removes raw tokens and Authorization headers from strings, objects, and errors', () => {
    const token = 'rw_secret_token_1234567890';
    const rawText = `Request failed with Authorization: Token ${token} and bearer Authorization: Bearer ${token}`;
    const cleaned = redactText(rawText, [token]);

    expect(cleaned).not.toContain(token);
    expect(cleaned).toContain('Authorization: Token [REDACTED]');
    expect(cleaned).toContain('Authorization: Bearer [REDACTED]');

    const sanitizedObj = redactValue(
      {
        headers: { Authorization: `Token ${token}` },
        nested: [{ note: `Leak ${token}` }],
      },
      [token],
    );
    expect(JSON.stringify(sanitizedObj)).not.toContain(token);
    expect(sanitizedObj.headers.Authorization).toBe('Token [REDACTED]');

    const errMessage = redactError(new Error(`401 for Token ${token}`), [token]);
    expect(errMessage).not.toContain(token);
  });
});

describe('plugin shell', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('performs zero DB writes on plugin load', async () => {
    const checkCurrentIsDbGraph = vi.fn(async () => true);
    const registerCommandPalette = vi.fn(() => false);
    const onCurrentGraphChanged = vi.fn(() => () => undefined);
    const beforeunload = vi.fn();
    const getCurrentGraph = vi.fn(async () => ({
      url: 'logseq_db_fresh_test',
      name: 'fresh_test',
      path: '/graphs/fresh_test',
    }));
    const getAllProperties = vi.fn(async () => []);
    const getAllTags = vi.fn(async () => []);
    const registerSlashCommand = vi.fn(() => false);
    const datascriptQuery = vi.fn(async () => []);
    const writeTrap = vi.fn();

    const mockSdk = {
      settings: {},
      updateSettings: writeTrap,
      beforeunload,
      ready: vi.fn((cb?: () => void) => {
        cb?.();
        return Promise.resolve();
      }),
      App: {
        checkCurrentIsDbGraph,
        registerCommandPalette,
        onCurrentGraphChanged,
        getCurrentGraph,
      },
      Editor: new Proxy(
        {
          getAllProperties,
          getAllTags,
          registerSlashCommand,
        },
        {
          get: (target, prop) =>
            prop in target ? target[prop as keyof typeof target] : writeTrap,
        },
      ),
      DB: new Proxy(
        {
          datascriptQuery,
        },
        {
          get: (target, prop) =>
            prop in target ? target[prop as keyof typeof target] : writeTrap,
        },
      ),
    } as unknown as ILSPluginUser;

    vi.stubGlobal('logseq', mockSdk);
    const mod = await import('../src/index');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(checkCurrentIsDbGraph).toHaveBeenCalledTimes(1);
    expect(onCurrentGraphChanged).toHaveBeenCalledTimes(1);
    expect(beforeunload).toHaveBeenCalledTimes(1);
    expect(registerSlashCommand).toHaveBeenCalledWith('import from readwise', expect.any(Function));
    expect(registerSlashCommand).toHaveBeenCalledWith('import from zotero', expect.any(Function));
    expect(writeTrap).not.toHaveBeenCalled();
    expect(mod.getActiveController()?.getSnapshot().graph).toMatchObject({
      status: 'uninitialized',
    });
    await mod.getActiveController()?.dispose();
  }, 15000);
});

describe('production bundle tree-shaking', () => {
  it('excludes smoke-probe code from standard production build', async () => {
    const prevProbeEnv = process.env.VITE_FOLIO_DEV_PROBE;
    const prevNodeEnv = process.env.NODE_ENV;
    delete process.env.VITE_FOLIO_DEV_PROBE;
    process.env.NODE_ENV = 'production';

    try {
      const output = await build({
        configFile: path.resolve(projectRoot, 'vite.config.ts'),
        mode: 'production',
        logLevel: 'silent',
        build: {
          write: false,
        },
      });

      const bundles = Array.isArray(output) ? output : [output];
      const artifacts = bundles.flatMap((bundle) => ('output' in bundle ? bundle.output : []));
      expect(artifacts.length).toBeGreaterThan(0);

      for (const item of artifacts) {
        const text = item.type === 'chunk' ? item.code : String(item.source);
        expect(item.fileName).not.toContain('smoke-probe');
        expect(text).not.toContain('runPhase0SmokeProbe');
        expect(text).not.toContain('runV2ImportContractProbe');
        expect(text).not.toContain('FOLIO-SMOKE');
        expect(text).not.toContain('Logseq Folio [Dev]: Run Phase-0 Smoke Probe');
        expect(text).not.toContain('Logseq Folio [Dev]: Run v2 Import Contract Probe');
      }
    } finally {
      if (prevProbeEnv !== undefined) {
        process.env.VITE_FOLIO_DEV_PROBE = prevProbeEnv;
      }
      if (prevNodeEnv !== undefined) {
        process.env.NODE_ENV = prevNodeEnv;
      } else {
        delete process.env.NODE_ENV;
      }
    }
  }, 30000);
});
