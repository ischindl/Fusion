import { describe, it, expect } from "vitest";
import {
  applySpecCreatedHeader,
  utcDateOfStoreStamp,
  STORE_OWNED_SPEC_HEADER_FIELDS,
} from "../tasks/spec-header-policy.js";

/*
FNXC:SpecHeaderOwnership 2026-12-10-22:55 (RUFU-910):
The spec header `**Created:**` is a store-owned field. These tests pin the deterministic
renderer that copies the truth from the card row's createdAt at every publishing seam,
including the bootstrap-stub guard: a stub whose description quotes `**Created:**` inside
a `## Repro` section must come back byte-identical, because unplanned-card classification
compares stub bytes exactly.
*/

const TRUTHFUL_DOC = (created: string, size = "L") => `# Task: RUFU-910 - Test card

**Created:** ${created}
**Size:** ${size}

## Original Description

<!-- fusion-original-description:start -->
Some operator description.
<!-- fusion-original-description:end -->

## What This Delivers

Truth.
`;

describe("utcDateOfStoreStamp", () => {
  it("renders the YYYY-MM-DD prefix of an ISO instant", () => {
    expect(utcDateOfStoreStamp("2026-11-04T09:00:00.000Z")).toBe("2026-11-04");
  });

  it("returns the UTC date for a late-evening instant, never a local roll", () => {
    // 23:59:59Z must stay 2026-11-08 even in a UTC+X host: the renderer is pure string
    // extraction, no Date, no timezone.
    expect(utcDateOfStoreStamp("2026-11-08T23:59:59.000Z")).toBe("2026-11-08");
  });

  it("returns null for absent or unparseable stamps", () => {
    expect(utcDateOfStoreStamp(undefined)).toBeNull();
    expect(utcDateOfStoreStamp(null)).toBeNull();
    expect(utcDateOfStoreStamp("")).toBeNull();
    expect(utcDateOfStoreStamp("not-a-date")).toBeNull();
    expect(utcDateOfStoreStamp("2026-13-40T00:00:00Z")).toBeNull();
  });
});

describe("applySpecCreatedHeader", () => {
  it("repairs a future-dated header to the store date", () => {
    // The shared lying constant the 2026-11-08 census found on cards born four days apart.
    const lying = TRUTHFUL_DOC("2026-11-09");
    expect(applySpecCreatedHeader(lying, "2026-11-04T09:00:00.000Z")).toBe(TRUTHFUL_DOC("2026-11-04"));
  });

  it("repairs a past-dated header to the store date", () => {
    const pastDated = TRUTHFUL_DOC("2026-10-29");
    expect(applySpecCreatedHeader(pastDated, "2026-11-04T09:00:00.000Z")).toBe(TRUTHFUL_DOC("2026-11-04"));
  });

  it("inserts the Created line before Size when absent", () => {
    const withoutCreated = `# Task: RUFU-910 - Test card

**Size:** M

## Mission

Something.
`;
    const expected = `# Task: RUFU-910 - Test card

**Created:** 2026-11-04
**Size:** M

## Mission

Something.
`;
    expect(applySpecCreatedHeader(withoutCreated, "2026-11-04T09:00:00.000Z")).toBe(expected);
  });

  it("returns a headerless document byte-identical (never invents metadata)", () => {
    const headerless = `# Task: RUFU-910 - Test card

## Mission

Something.
`;
    expect(applySpecCreatedHeader(headerless, "2026-11-04T09:00:00.000Z")).toBe(headerless);
  });

  it("returns a bootstrap stub quoting **Created:** inside its description byte-identical", () => {
    // isBootstrapPromptStub compares stub bytes exactly; an edited stub would silently mark
    // unplanned cards as specified. The quoted lines live below the first H2, outside the
    // header region.
    const stub = `# RUFU-42: Imported issue

## Repro

**Created:** 2026-11-09
**Size:** L

steps to reproduce
`;
    expect(applySpecCreatedHeader(stub, "2026-11-04T09:00:00.000Z")).toBe(stub);
  });

  it("is idempotent across two calls", () => {
    const once = applySpecCreatedHeader(TRUTHFUL_DOC("2026-11-09"), "2026-11-04T09:00:00.000Z");
    const twice = applySpecCreatedHeader(once, "2026-11-04T09:00:00.000Z");
    expect(twice).toBe(once);
  });

  it("leaves a truthful header byte-identical (no rewrite of equal value)", () => {
    const truthful = TRUTHFUL_DOC("2026-11-04");
    expect(applySpecCreatedHeader(truthful, "2026-11-04T09:00:00.000Z")).toBe(truthful);
  });

  it("is a no-op for absent or unparseable createdAt", () => {
    const lying = TRUTHFUL_DOC("2026-11-09");
    expect(applySpecCreatedHeader(lying, undefined)).toBe(lying);
    expect(applySpecCreatedHeader(lying, "garbage")).toBe(lying);
  });

  it("keeps everything after the header line byte-identical", () => {
    const doc = TRUTHFUL_DOC("2026-11-09");
    const stamped = applySpecCreatedHeader(doc, "2026-11-04T09:00:00.000Z");
    const tail = (s: string) => s.slice(s.indexOf("**Size:**"));
    expect(tail(stamped)).toBe(tail(doc));
  });

  it("exposes Created as the only store-owned header field today", () => {
    expect(STORE_OWNED_SPEC_HEADER_FIELDS).toEqual(["Created"]);
  });
});