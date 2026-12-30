const REDACTED = '[REDACTED]';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactText(input: string, secrets: readonly string[] = []): string {
  let output = input
    .replace(/(Authorization\s*:\s*Token\s+)[^\s"',;]+/gi, `$1${REDACTED}`)
    .replace(/(Authorization\s*:\s*Bearer\s+)[^\s"',;]+/gi, `$1${REDACTED}`)
    .replace(/(["']?(?:Zotero-API-Key|zoteroApiKey)["']?\s*:\s*["']?)[^\s"',;}]+/gi, `$1${REDACTED}`)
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
      const lowerKey = k.toLowerCase();
      if (lowerKey === 'authorization' && typeof v === 'string') {
        out[k] = redactText(v, secrets);
      } else if (
        (lowerKey === 'zotero-api-key' || lowerKey === 'zoteroapikey') &&
        typeof v === 'string'
      ) {
        out[k] = v.length > 0 ? REDACTED : v;
      } else {
        out[k] = redactValue(v, secrets);
      }
    }
    return out as T;
  }
  return value;
}

function safeJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    const serialized = JSON.stringify(value, (_key, current: unknown) => {
      if (typeof current === 'bigint') {
        return current.toString();
      }
      if (current !== null && typeof current === 'object') {
        if (seen.has(current)) {
          return '[Circular]';
        }
        seen.add(current);
      }
      return current;
    });
    return serialized ?? String(value);
  } catch {
    return '[Unserializable Object]';
  }
}

function readStringField(record: Record<string, unknown>, key: string): string | null {
  const val = record[key];
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return null;
}

function readCodeField(record: Record<string, unknown>): string | null {
  const val = record.code;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return String(val);
  }
  return null;
}

function formatObjectError(value: object): string {
  try {
    const record = value as Record<string, unknown>;
    const nestedError = record.error;
    const primary =
      readStringField(record, 'message') ??
      readStringField(record, 'msg') ??
      readStringField(record, 'error') ??
      (nestedError instanceof Error ? `${nestedError.name}: ${nestedError.message}` : null);

    if (primary !== null) {
      const name = readStringField(record, 'name');
      const code = readCodeField(record);
      const prefixParts: string[] = [];
      if (name !== null) {
        prefixParts.push(name);
      }
      if (code !== null) {
        prefixParts.push(code);
      }
      return prefixParts.length > 0 ? `${prefixParts.join(' ')}: ${primary}` : primary;
    }

    return safeJsonStringify(value);
  } catch {
    return '[Unserializable Object]';
  }
}

export function redactError(error: unknown, secrets: readonly string[] = []): string {
  if (error instanceof Error) {
    const base = `${error.name}: ${error.message}`;
    return redactText(base, secrets);
  }
  if (typeof error === 'string') {
    return redactText(error, secrets);
  }
  if (error !== null && typeof error === 'object') {
    return redactText(formatObjectError(error), secrets);
  }
  return redactText(String(error), secrets);
}
