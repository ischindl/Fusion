declare module "@fusion/test-utils/pg-test-harness" {
  import type { describe } from "vitest";

  export const PG_AVAILABLE: boolean;
  export const PG_TEST_URL_BASE: string;
  export const DEFAULT_PG_TEST_PORT: number;
  export const DEFAULT_PG_TEST_URL_BASE: string;
  export const pgDescribe: typeof describe;
}
