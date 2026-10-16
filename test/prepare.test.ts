import { describe, expect, test } from "bun:test";
import { classifyPath } from "../src/pipeline/exclusions.ts";
import { parseNameStatus } from "../src/pipeline/prepare.ts";

describe("classifyPath", () => {
  test("excludes dependencies, generated files, and secrets", () => {
    expect(classifyPath("node_modules/zod/index.js")).toBe("dependency");
    expect(classifyPath("bun.lock")).toBe("generated");
    expect(classifyPath("web/dist/app.js")).toBe("generated");
    expect(classifyPath(".env.production")).toBe("secret");
    expect(classifyPath("config/master.key")).toBe("secret");
  });

  test("keeps source files and example env files", () => {
    expect(classifyPath("src/cli.ts")).toBeUndefined();
    expect(classifyPath(".env.example")).toBeUndefined();
  });
});

describe("parseNameStatus", () => {
  test("parses plain and renamed entries", () => {
    const output = ["M", "src/a.ts", "R087", "src/old.ts", "src/new.ts", "D", "src/gone.ts", ""].join("\0");
    expect(parseNameStatus(output)).toEqual([
      { path: "src/a.ts", status: "modified" },
      { path: "src/new.ts", status: "renamed", previousPath: "src/old.ts" },
      { path: "src/gone.ts", status: "deleted" },
    ]);
  });
});
