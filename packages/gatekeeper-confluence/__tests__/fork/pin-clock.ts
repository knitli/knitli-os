// Fork: pins `Date` to the fixtures' year. The configurator drops the year from a date label only in
// the current year, so upstream's "Oct 20" expectations broke at the 2027 rollover. Import for its
// side effect from a test file; the hooks apply to that file's tests.

import { afterEach, beforeEach, vi } from "vitest";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-04T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});
