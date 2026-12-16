import { Effect, Layer, Scope } from 'effect';
import { TestClock } from 'effect/testing';

export function runEffect<A, E>(effect: Effect.Effect<A, E, never>): Promise<A>;
export function runEffect<A, E, R, E2 = never>(
  effect: Effect.Effect<A, E, R>,
  layer: Layer.Layer<R, E2, never>,
): Promise<A>;
export function runEffect<A, E, R, E2 = never>(
  effect: Effect.Effect<A, E, R>,
  layer?: Layer.Layer<R, E2, never>,
): Promise<A> {
  const runnable = layer
    ? Effect.provide(effect, Layer.fresh(layer), { local: true })
    : (effect as Effect.Effect<A, E, never>);
  return Effect.runPromise(runnable);
}

export function runEffectScoped<A, E>(
  effect: Effect.Effect<A, E, Scope.Scope>,
): Promise<A>;
export function runEffectScoped<A, E, R, E2 = never>(
  effect: Effect.Effect<A, E, R | Scope.Scope>,
  layer: Layer.Layer<Exclude<R, Scope.Scope>, E2, never>,
): Promise<A>;
export function runEffectScoped<A, E, R, E2 = never>(
  effect: Effect.Effect<A, E, R | Scope.Scope>,
  layer?: Layer.Layer<Exclude<R, Scope.Scope>, E2, never>,
): Promise<A> {
  const scoped = Effect.scoped(effect);
  const runnable = layer
    ? Effect.provide(scoped, Layer.fresh(layer), { local: true })
    : (scoped as Effect.Effect<A, E, never>);
  return Effect.runPromise(runnable);
}

export function runWithTestClock<A, E>(
  effect: Effect.Effect<A, E, TestClock.TestClock | Scope.Scope>,
): Promise<A>;
export function runWithTestClock<A, E, R, E2 = never>(
  effect: Effect.Effect<A, E, R | TestClock.TestClock | Scope.Scope>,
  layer: Layer.Layer<Exclude<R, TestClock.TestClock | Scope.Scope>, E2, never>,
): Promise<A>;
export function runWithTestClock<A, E, R, E2 = never>(
  effect: Effect.Effect<A, E, R | TestClock.TestClock | Scope.Scope>,
  layer?: Layer.Layer<Exclude<R, TestClock.TestClock | Scope.Scope>, E2, never>,
): Promise<A> {
  const testClockLayer = Layer.fresh(TestClock.layer());
  const fullLayer = layer
    ? Layer.provideMerge(Layer.fresh(layer), testClockLayer)
    : testClockLayer;
  const runnable = Effect.scoped(effect).pipe(
    Effect.provide(fullLayer, { local: true }),
  );
  return Effect.runPromise(runnable as Effect.Effect<A, E | E2, never>);
}
