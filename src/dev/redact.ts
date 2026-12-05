const REDACTED = '[REDACTED]';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactText(input: string, secrets: readonly string[] = []): string {
  let output = input
    .replace(/(Authorization\s*:\s*Token\s+)[^\s"',;]+/gi, `$1${REDACTED}`)
    .replace(/(Authorization\s*:\s*Bearer\s+)[^\s"',;]+/gi, `$1${REDACTED}`)
    .replace(/(\bToken\s+)[A-Za-z0-9._~+/-]{8,}=*/g, `$1${REDACTED}`);

  for (const secret of secrets) {
    if (secret.length > 0) {
      output = output.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED);
    }
  }
  return output;
}

export function redactValue<T>(value: T, secrets: readonly string[] = []): T {
  if (typeof value === 'string') {
    return redactText(value, secrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secrets)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k.toLowerCase() === 'authorization' && typeof v === 'string') {
        out[k] = redactText(v, secrets);
      } else {
        out[k] = redactValue(v, secrets);
      }
    }
    return out as T;
  }
  return value;
}

export function redactError(error: unknown, secrets: readonly string[] = []): string {
  if (error instanceof Error) {
    const base = `${error.name}: ${error.message}`;
    return redactText(base, secrets);
  }
  return redactText(String(error), secrets);
}
