import { redactError, redactText } from '../../dev/redact';
import { SOURCE_ERROR_CODES } from '../../i18n/descriptors';
import {
  SourceAuthError,
  SourceNotFoundError,
  SourceRateLimitError,
  SourceTransientError,
  type SourceError,
  type SourceNotFoundReason,
} from '../types';

export {
  SourceAuthError,
  SourceNotFoundError,
  SourceRateLimitError,
  SourceTransientError,
  type SourceError,
  type SourceNotFoundReason,
};

export const ZOTERO_SOURCE_ID = 'zotero' as const;

export function buildZoteroTokenSecrets(apiKey: string): readonly string[] {
  const trimmed = apiKey.trim();
  const secrets: string[] = [];
  if (apiKey.length > 0) {
    secrets.push(apiKey);
  }
  if (trimmed.length > 0 && trimmed !== apiKey) {
    secrets.push(trimmed);
  }
  return secrets;
}

export function summarizeZoteroBody(bodyText: string, secrets: readonly string[]): string {
  const snippet = bodyText.trim().slice(0, 240);
  if (snippet.length === 0) {
    return '';
  }
  return `: ${redactText(snippet, secrets)}`;
}

export interface ZoteroAuthErrorOptions {
  readonly status?: number;
  readonly code?: string;
}

export function makeZoteroAuthError(
  message: string,
  options: ZoteroAuthErrorOptions = {},
  secrets: readonly string[] = [],
): SourceAuthError {
  return new SourceAuthError({
    sourceId: ZOTERO_SOURCE_ID,
    code: options.code ?? SOURCE_ERROR_CODES.zoteroKeyInvalid,
    status: options.status ?? 403,
    message: redactText(message, secrets),
  });
}

export function makeZoteroKeyInvalidError(
  message: string,
  status = 403,
  secrets: readonly string[] = [],
): SourceAuthError {
  return makeZoteroAuthError(
    message,
    { status, code: SOURCE_ERROR_CODES.zoteroKeyInvalid },
    secrets,
  );
}

export function makeZoteroLibraryPermissionDeniedError(
  message = 'Zotero API key does not grant personal library read access',
  secrets: readonly string[] = [],
): SourceAuthError {
  return makeZoteroAuthError(
    message,
    { status: 403, code: SOURCE_ERROR_CODES.zoteroPermissionLibraryDenied },
    secrets,
  );
}

export function makeZoteroRateLimitError(
  message: string,
  retryAfterMs: number | null,
  secrets: readonly string[] = [],
  status = 429,
): SourceRateLimitError {
  return new SourceRateLimitError({
    sourceId: ZOTERO_SOURCE_ID,
    code: 'ZOTERO_RATE_LIMITED',
    status,
    message: redactText(message, secrets),
    retryAfterMs,
  });
}

export interface ZoteroTransientErrorOptions {
  readonly status?: number | null;
  readonly code?: string;
  readonly retryAfterMs?: number | null;
}

export function makeZoteroTransientError(
  message: string,
  options: ZoteroTransientErrorOptions = {},
  secrets: readonly string[] = [],
): SourceTransientError {
  return new SourceTransientError({
    sourceId: ZOTERO_SOURCE_ID,
    code: options.code ?? 'ZOTERO_TRANSIENT_ERROR',
    status: options.status ?? null,
    message: redactText(message, secrets),
    retryAfterMs: options.retryAfterMs ?? null,
  });
}

export function makeZoteroNetworkError(
  prefix: string,
  error: unknown,
  secrets: readonly string[] = [],
): SourceTransientError {
  return new SourceTransientError({
    sourceId: ZOTERO_SOURCE_ID,
    code: 'ZOTERO_NETWORK_ERROR',
    status: null,
    message: `${prefix}: ${redactError(error, secrets)}`,
    retryAfterMs: null,
  });
}

export function makeZoteroNotFoundError(
  remoteDocId: string,
  message = `Zotero item not found: ${remoteDocId}`,
  secrets: readonly string[] = [],
  reason?: SourceNotFoundReason,
): SourceNotFoundError {
  return new SourceNotFoundError({
    sourceId: ZOTERO_SOURCE_ID,
    remoteDocId,
    message: redactText(message, secrets),
    ...(reason !== undefined ? { reason } : {}),
  });
}
