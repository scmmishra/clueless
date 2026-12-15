import { describe, expect, test } from "bun:test";
import {
  ASTRA_MODEL,
  EFFORT_LEVELS,
  FABLE_MODEL,
  HAIKU_MODEL,
  LUNA_MODEL,
  MODEL_NAMES,
  OPUS_MODEL,
  parseModelSpec,
  providerForModel,
  SOL_MODEL,
  SONNET_MODEL,
  TERRA_MODEL,
} from "../src/models.ts";

describe("MODEL_NAMES and providerForModel", () => {
  test("maps all short aliases to their expected full IDs", () => {
    expect(MODEL_NAMES).toEqual({
      opus: OPUS_MODEL,
      fable: FABLE_MODEL,
      sonnet: SONNET_MODEL,
      haiku: HAIKU_MODEL,
      astra: ASTRA_MODEL,
      sol: SOL_MODEL,
      terra: TERRA_MODEL,
      luna: LUNA_MODEL,
    });
    expect(ASTRA_MODEL).toBe("gpt-6.3-astra");
    expect(SOL_MODEL).toBe("gpt-6.2-sol");
    expect(TERRA_MODEL).toBe("gpt-6.1-terra");
    expect(LUNA_MODEL).toBe("gpt-6-luna");
  });

  test("identifies claude and codex providers from model IDs", () => {
    expect(providerForModel("claude-opus-5-5")).toBe("claude");
    expect(providerForModel("claude-sonnet-5-5")).toBe("claude");
    expect(providerForModel("gpt-6.3-astra")).toBe("codex");
    expect(providerForModel("gpt-6.2-sol")).toBe("codex");
    expect(providerForModel("gpt-6.1-terra")).toBe("codex");
    expect(providerForModel("gpt-6-luna")).toBe("codex");
    expect(providerForModel("gpt-5.4")).toBe("codex");
    expect(providerForModel("o3")).toBe("codex");
    expect(providerForModel("o3-pro")).toBe("codex");
    expect(providerForModel("o4-mini")).toBe("codex");
    expect(() => providerForModel("llama-3")).toThrow("Unsupported model");
  });
});

describe("parseModelSpec", () => {
  test("parses aliases and full IDs with or without :effort", () => {
    expect(parseModelSpec("opus")).toEqual({ model: OPUS_MODEL, provider: "claude" });
    expect(parseModelSpec("astra")).toEqual({ model: ASTRA_MODEL, provider: "codex" });
    expect(parseModelSpec("sol:high")).toEqual({ model: SOL_MODEL, provider: "codex", effort: "high" });
    expect(parseModelSpec("terra:low")).toEqual({ model: TERRA_MODEL, provider: "codex", effort: "low" });
    expect(parseModelSpec("luna:medium")).toEqual({ model: LUNA_MODEL, provider: "codex", effort: "medium" });
    expect(parseModelSpec("gpt-5.4")).toEqual({ model: "gpt-5.4", provider: "codex" });
    expect(parseModelSpec("o3")).toEqual({ model: "o3", provider: "codex" });
    expect(parseModelSpec("o4-mini:high")).toEqual({ model: "o4-mini", provider: "codex", effort: "high" });
    expect(parseModelSpec("opus:max")).toEqual({ model: OPUS_MODEL, provider: "claude", effort: "max" });
    expect(parseModelSpec("astra:max")).toEqual({ model: ASTRA_MODEL, provider: "codex", effort: "max" });
    expect(parseModelSpec("astra:xhigh")).toEqual({ model: ASTRA_MODEL, provider: "codex", effort: "xhigh" });
    expect(parseModelSpec("claude-sonnet-5-5:medium")).toEqual({
      model: "claude-sonnet-5-5",
      provider: "claude",
      effort: "medium",
    });
  });

  test("rejects malformed specs, unknown models, and invalid efforts", () => {
    for (const bad of ["", ":high", "opus:", "opus:high:extra", "claude-", "gpt-"]) {
      expect(() => parseModelSpec(bad)).toThrow();
    }
    expect(() => parseModelSpec("gpt")).toThrow("Choose from opus, fable, sonnet, haiku, astra, sol, terra, luna");
    expect(() => parseModelSpec("opus:extreme")).toThrow(`Choose from ${EFFORT_LEVELS.join(", ")}`);
  });
});
