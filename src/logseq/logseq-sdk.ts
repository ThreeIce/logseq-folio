import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { deriveGraphKey } from '../config/local-config';
import { redactError } from '../dev/redact';

export class LogseqSdkError extends Schema.TaggedError<LogseqSdkError>()('LogseqSdkError', {
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export class LogseqSdk extends Context.Service<LogseqSdk, ILSPluginUser>()(
  '@logseq-folio/LogseqSdk',
) {
  static readonly layer = (sdk: ILSPluginUser): Layer.Layer<LogseqSdk> =>
    Layer.succeed(LogseqSdk, sdk);
}

export function trySdkPromise<A>(
  operation: string,
  fn: () => Promise<A>,
): Effect.Effect<A, LogseqSdkError> {
  return Effect.tryPromise({
    try: fn,
    catch: (cause) =>
      new LogseqSdkError({
        operation,
        message: `[${operation}] ${redactError(cause)}`,
        cause,
      }),
  });
}

export function checkDbGraph(): Effect.Effect<boolean, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const isDb = yield* trySdkPromise('App.checkCurrentIsDbGraph', () =>
      sdk.App.checkCurrentIsDbGraph(),
    );
    return Boolean(isDb);
  });
}

export function getCurrentGraphKey(): Effect.Effect<string | null, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const graph = yield* trySdkPromise('App.getCurrentGraph', () => sdk.App.getCurrentGraph());
    return deriveGraphKey(graph);
  });
}
