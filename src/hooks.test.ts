import { describe, expect, it } from "vitest";
import { runHook } from "./hooks";

/**
 * Runs `action` and returns the reasons of the promise rejections that nobody
 * handled. With Node.js' default settings a single one ends the process.
 *
 * The hooks in these tests are plain functions on purpose: `vi.fn` attaches its
 * own handler to a returned promise, which would hide an unhandled rejection.
 */
const unhandledRejectionsDuring = async (
  action: () => void,
): Promise<unknown[]> => {
  const reasons: unknown[] = [];
  const record = (reason: unknown): void => {
    reasons.push(reason);
  };
  process.on("unhandledRejection", record);
  try {
    action();
    // Node.js reports them once the microtask queue is empty, so before the
    // next turn of the event loop.
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", record);
  }
  return reasons;
};

const fail = (): never => {
  throw new Error("hook failed");
};

describe("runHook", () => {
  it("calls the hook once, immediately, and does not hand back its result", async () => {
    const events: string[] = [];

    const rejections = await unhandledRejectionsDuring(() => {
      const returned: unknown = runHook(() => {
        events.push("hook");
        return Promise.resolve("ignored");
      });
      events.push("caller continues");
      expect(returned).toBeUndefined();
    });

    expect(events).toEqual(["hook", "caller continues"]);
    expect(rejections).toEqual([]);
  });

  it.each<[string, () => unknown]>([
    ["throws", fail],
    ["returns a promise that rejects", async (): Promise<never> => fail()],
    ["returns a thenable whose `then` throws", (): unknown => ({ then: fail })],
    [
      // The only case where attaching the handler throws synchronously.
      "returns a promise whose own `then` throws",
      (): unknown => Object.assign(Promise.resolve(), { then: fail }),
    ],
  ])("contains a hook that %s", async (_failure, call) => {
    const rejections = await unhandledRejectionsDuring(() => {
      expect(() => runHook(call)).not.toThrow();
    });

    expect(rejections).toEqual([]);
  });
});
