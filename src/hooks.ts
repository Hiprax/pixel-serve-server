/**
 * Runs an observability hook (`onError`, `onComplete`) so that it can affect
 * neither the response nor the process:
 *
 * - A synchronous throw is swallowed.
 * - A returned promise is not awaited, and its rejection is swallowed. Without
 *   a handler, a rejecting `async` hook would be an unhandled rejection, which
 *   ends the Node.js process by default.
 *
 * The handler is attached inside the `try` because that can throw as well, for
 * example when the returned promise has a `then` of its own that throws.
 */
export const runHook = (call: () => unknown): void => {
  try {
    Promise.resolve(call()).catch(() => {});
  } catch {
    // Intentionally suppressed: a hook must never break a request.
  }
};
