import { redactError, redactText } from '../../dev/redact';
import {
  SourceAuthError,
  SourceNotFoundError,
  SourceRateLimitError,
  SourceTransientError,
  type SourceError,
} from '../types';

export {
  SourceAuthError,
  SourceNotFoundError,
  SourceRateLimitError,
  SourceTransientError,
  type SourceError,
};

const READWISE_SOURCE_ID = 'readwise-reader';

export function buildTokenSecrets(token: string): readonly string[] {
  const trimmed = token.trim();
  const secrets: string[] = [];
  if (token.length > 0) {
    secrets.push(token);
  }
  if (trimmed.length > 0 && trimmed !== token) {
    secrets.push(trimmed);
  }
  return secrets;
}

export function summarizeBody(bodyText: string, secrets: readonly string[]): string {
  const snippet = bodyText.trim().slice(0, 240);
  if (snippet.length === 0) {
    return '';
  }
  return `: ${redactText(snippet, secrets)}`;
}

export function makeReadwiseAuthError(
  message: string,
  secrets: readonly string[] = [],
): SourceAuthError {
  return new SourceAuthError({
    sourceId: READWISE_SOURCE_ID,
    code: 'READER_AUTH_INVALID',
    status: 401,
    message: redactText(message, secrets),
  });
}

export function makeReadwiseRateLimitError(
  message: string,
  retryAfterMs: number | null,
  secrets: readonly string[] = [],
): SourceRateLimitError {
  return new SourceRateLimitError({
    sourceId: READWISE_SOURCE_ID,
    code: 'READER_RATE_LIMITED',
    status: 429,
    message: redactText(message, secrets),
    retryAfterMs,
  });
}

export interface ReadwiseTransientErrorOptions {
  readonly status?: number | null;
  readonly code?: string;
  readonly retryAfterMs?: number | null;
}

export function makeReadwiseTransientError(
  message: string,
  options: ReadwiseTransientErrorOptions = {},
  secrets: readonly string[] = [],
): SourceTransientError {
  return new SourceTransientError({
    sourceId: READWISE_SOURCE_ID,
    code: options.code ?? 'READER_TRANSIENT_ERROR',
    status: options.status ?? null,
    message: redactText(message, secrets),
    retryAfterMs: options.retryAfterMs ?? null,
  });
}

export function makeReadwiseNetworkError(
  prefix: string,
  error: unknown,
  secrets: readonly string[] = [],
): SourceTransientError {
  return new SourceTransientError({
    sourceId: READWISE_SOURCE_ID,
    code: 'READER_NETWORK_ERROR',
    status: null,
    message: `${prefix}: ${redactError(error, secrets)}`,
    retryAfterMs: null,
  });
}

export function makeReadwiseNotFoundError(
  remoteDocId: string,
  message = `Readwise document not found: ${remoteDocId}`,
): SourceNotFoundError {
  return new SourceNotFoundError({
    sourceId: READWISE_SOURCE_ID,
    remoteDocId,
    message,
  });
}

export function isSourceAuthError(error: unknown): error is SourceAuthError {
  return error instanceof SourceAuthError;
}

export function isSourceRateLimitError(error: unknown): error is SourceRateLimitError {
  return error instanceof SourceRateLimitError;
}

export function isSourceTransientError(error: unknown): error is SourceTransientError {
  return error instanceof SourceTransientError;
}

export function isSourceNotFoundError(error: unknown): error is SourceNotFoundError {
  return error instanceof SourceNotFoundError;
}

export function isSourceError(error: unknown): error is SourceError {
  return (
    isSourceAuthError(error) ||
    isSourceRateLimitError(error) ||
    isSourceTransientError(error) ||
    isSourceNotFoundError(error)
  );
}
