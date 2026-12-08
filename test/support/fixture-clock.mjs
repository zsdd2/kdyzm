import { beforeEach } from 'node:test';

// Fixed business fixtures must not age into the historical-order filter as wall time passes.
// Mock Date only; real timers remain active, and TestContext restores the clock after each test.
export function useFixtureClock(now) {
  beforeEach(context => context.mock.timers.enable({ apis: ['Date'], now }));
}
