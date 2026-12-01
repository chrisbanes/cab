import type { StandaloneService } from "../../src/standalone/service.js";

// Tests reach the service's private lifecycle state only through these helpers.

/** The published component record; throws "Service is not started" when unpublished. */
export function startedOf(service: StandaloneService) {
  // biome-ignore lint/complexity/useLiteralKeys: private member access for tests
  return service["started"]();
}

/** The published component record, or undefined. */
export function publishedOf(service: StandaloneService) {
  // biome-ignore lint/complexity/useLiteralKeys: private member access for tests
  return service["current"];
}

/** The components start() acquired, which teardown releases. */
export function acquiredOf(service: StandaloneService) {
  // biome-ignore lint/complexity/useLiteralKeys: private member access for tests
  return service["acquired"];
}

export function timersOf(service: StandaloneService) {
  // biome-ignore lint/complexity/useLiteralKeys: private member access for tests
  return service["timers"];
}

/** Simulates a crash: the service stops admitting without any teardown. */
export function unpublish(service: StandaloneService): void {
  // biome-ignore lint/complexity/useLiteralKeys: private member access for tests
  service["current"] = undefined;
}

/** The service's open database, for tests that seed or inspect persisted rows. */
export function databaseOf(service: StandaloneService) {
  // biome-ignore lint/complexity/useLiteralKeys: private member access for tests
  const db = service["db"];
  if (!db) throw new Error("Service database is not open");
  return db;
}

/** Work ids whose turn the service is still driving. */
export function activeWorkIdsOf(service: StandaloneService): string[] {
  // biome-ignore lint/complexity/useLiteralKeys: private member access for tests
  return [...service["activeByWorkId"].keys()];
}

/**
 * Stops the service without the planned-shutdown drain, so running work is left
 * as a crash leaves it: the runtime stop is the only thing that reaches it.
 */
export function stopWithoutDrain(service: StandaloneService): Promise<void> {
  // biome-ignore lint/complexity/useLiteralKeys: private member access for tests
  const acquired = service["acquired"];
  if (acquired) delete acquired.supervisor;
  return service.stop();
}

/** The running runtimes by harness, so a test can remove one under an admitted turn. */
export function runtimesOf(service: StandaloneService) {
  // biome-ignore lint/complexity/useLiteralKeys: private member access for tests
  return service["runtimes"];
}

/**
 * Runs a scheduler pass that settles open delegates, as the first pass after an upgrade does.
 * Later passes skip settlement once none remain, so a test that creates a delegate asks again.
 */
export function settleDelegates(service: StandaloneService): Promise<void> {
  // biome-ignore lint/complexity/useLiteralKeys: private member access for tests
  service["openDelegates"] = true;
  // biome-ignore lint/complexity/useLiteralKeys: private member access for tests
  return service["wakeScheduler"]();
}
