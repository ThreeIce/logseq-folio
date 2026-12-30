import { describe, expect, it } from 'vitest';
import { redactError, redactText, redactValue } from '../../src/dev/redact';

describe('redactError', () => {
  it('formats plain SDK error objects with message/msg and code while redacting secrets', () => {
    const output = redactError(
      { msg: 'Invalid date with Token rw_secret', code: 'E_DATE' },
      ['rw_secret'],
    );
    expect(output).not.toContain('[object Object]');
    expect(output).not.toContain('rw_secret');
    expect(output).toContain('Invalid date');
    expect(output).toContain('E_DATE');
    expect(output).toContain('[REDACTED]');
  });

  it('serializes plain objects without message fields as JSON and redacts secrets', () => {
    const output = redactError({ foo: 'bar', secret: 'rw_token_123' }, ['rw_token_123']);
    expect(output).not.toContain('[object Object]');
    expect(output).toContain('"foo":"bar"');
    expect(output).not.toContain('rw_token_123');
    expect(output).toContain('[REDACTED]');
  });

  it('handles circular plain objects safely without throwing or outputting [object Object]', () => {
    const circular: Record<string, unknown> = { detail: 'loop with rw_secret' };
    circular.self = circular;

    const output = redactError(circular, ['rw_secret']);
    expect(output).not.toContain('[object Object]');
    expect(output).not.toContain('rw_secret');
    expect(output).toContain('[Circular]');
    expect(output).toContain('[REDACTED]');
  });

  it('preserves Error formatting and redacts secrets', () => {
    const output = redactError(new TypeError('Boom rw_secret'), ['rw_secret']);
    expect(output).toBe('TypeError: Boom [REDACTED]');
  });
});

describe('Zotero-API-Key redaction', () => {
  it('redacts Zotero-API-Key headers and JSON strings case-insensitively', () => {
    expect(redactText('Failed with Zotero-API-Key: zot_abc123; retrying')).toBe(
      'Failed with Zotero-API-Key: [REDACTED]; retrying',
    );
    expect(redactText('{"zotero-api-key": "zot_json_456", "ok": true}')).toBe(
      '{"zotero-api-key": "[REDACTED]", "ok": true}',
    );
    expect(redactText('{"ZOTERO-API-KEY":"zot_json_789"}')).toBe(
      '{"ZOTERO-API-KEY":"[REDACTED]"}',
    );
    expect(redactText('{"zoteroApiKey":"zot_json_camel"}')).toBe(
      '{"zoteroApiKey":"[REDACTED]"}',
    );
  });

  it('redacts zotero-api-key and zoteroApiKey object keys in redactValue', () => {
    const output = redactValue({
      headers: {
        'Zotero-API-Key': 'zot_hdr_secret',
        'zotero-api-key': 'zot_lower_secret',
      },
      zoteroApiKey: 'zot_camel_secret',
      ZoteroApiKey: 'zot_pascal_secret',
      emptyKey: '',
      zoteroKey: 'not_a_key_field',
    });

    expect(output).toEqual({
      headers: {
        'Zotero-API-Key': '[REDACTED]',
        'zotero-api-key': '[REDACTED]',
      },
      zoteroApiKey: '[REDACTED]',
      ZoteroApiKey: '[REDACTED]',
      emptyKey: '',
      zoteroKey: 'not_a_key_field',
    });
  });
});
