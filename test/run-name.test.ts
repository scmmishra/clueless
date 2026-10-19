import { describe, expect, test } from "bun:test";
import { generateRunName, RUN_NAME_PATTERN } from "../src/run-name.ts";

describe("generateRunName", () => {
  test("makes an adjective, a noun and a short suffix that cannot be misread", () => {
    for (let index = 0; index < 200; index++) expect(generateRunName()).toMatch(RUN_NAME_PATTERN);
  });

  test("uses the random source for every part", () => {
    expect(generateRunName(() => 0)).toBe("bold-badger-222");
    expect(generateRunName(() => 0.999999)).toBe("spruce-lark-zzz");
  });

  test("rarely repeats", () => {
    expect(new Set(Array.from({ length: 1000 }, () => generateRunName())).size).toBeGreaterThan(995);
  });
});
