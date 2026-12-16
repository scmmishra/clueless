import { describe, expect, test } from "bun:test";
import { formatModelSpec, formatTokenCount, formatTokens } from "../src/format.ts";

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

describe("formatTokenCount", () => {
  test("drops the unit word for table cells", () => {
    expect(formatTokenCount(656_000)).toBe("656k");
    expect(formatTokenCount(42)).toBe("42");
  });
});

describe("formatModelSpec", () => {
  test("joins a model and its effort as the CLI takes them", () => {
    expect(formatModelSpec("opus", "high")).toBe("opus:high");
  });

  test("shows the model alone when it does not support effort", () => {
    expect(formatModelSpec("haiku", null)).toBe("haiku");
  });
});
