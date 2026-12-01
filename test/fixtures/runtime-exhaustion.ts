import type { StandaloneServiceOptions } from "../../src/standalone/service.js";
import { OperatorFixtureRuntime } from "./operator-web.js";
import { flush, ManualRestartClock, settle } from "./restart-clock.js";

/**
 * A Codex runtime that can be told to fail every start, with a fake restart clock, so a fixture
 * can drive the runtime through its 30 s / 2 min / 10 min retries without waiting.
 */
export function exhaustibleRuntime() {
  const clock = new ManualRestartClock();
  const gate = { failStarts: false, starts: 0 };
  class Runtime extends OperatorFixtureRuntime {
    override async start() {
      gate.starts++;
      if (gate.failStarts) throw new Error("App Server will not start");
    }
  }
  const serviceOptions: StandaloneServiceOptions = {
    runtimeRestart: { clock, wallNow: clock.wallNow },
  };
  return {
    clock,
    gate,
    serviceOptions,
    factory: () => new Runtime(),
    /** Crashes the live runtime and runs all three failing retries to exhaustion. */
    async exhaust(runtime: { crash(): void }) {
      gate.failStarts = true;
      runtime.crash();
      for (const delay of [30_000, 120_000, 600_000]) {
        const before = gate.starts;
        // A retry only starts when its sleep fires; a runtime already partway through the
        // schedule has nothing due at the later delays, so only wait when a sleep fired.
        if (clock.advance(delay) > 0)
          await settle(
            () => gate.starts !== before,
            () => ({ starts: gate.starts }),
          );
        // Lets the turn just started finish queuing follow-up work; nothing observable to wait on.
        await flush();
      }
    },
  };
}
