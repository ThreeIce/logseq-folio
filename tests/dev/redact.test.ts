import { describe, expect, it } from 'vitest';
import { redactError } from '../../src/dev/redact';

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
