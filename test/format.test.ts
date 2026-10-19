import { describe, expect, test } from "bun:test";
import { formatTokens } from "../src/format.ts";

describe("formatTokens", () => {
  test("shows small counts in full", () => {
    expect(formatTokens(0)).toBe("0 tokens");
    expect(formatTokens(999)).toBe("999 tokens");
  });

  test("rounds thousands and millions to one decimal", () => {
    expect(formatTokens(1_000)).toBe("1k tokens");
    expect(formatTokens(48_250)).toBe("48.3k tokens");
    expect(formatTokens(1_234_567)).toBe("1.2M tokens");
  });
});
