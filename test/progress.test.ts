import { describe, expect, test } from "bun:test";
import { alignColumns } from "../src/progress.ts";

describe("alignColumns", () => {
  test("pads the result to the left and the numbers to the right", () => {
    expect(
      alignColumns([
        ["0 findings", "10 turns", "18.3k tokens", "~$0.23", "1m 03s"],
        ["1 finding", "7 turns", "12k tokens", "~$0.15", "43s"],
      ]),
    ).toEqual([
      "0 findings   10 turns   18.3k tokens   ~$0.23   1m 03s",
      "1 finding     7 turns     12k tokens   ~$0.15      43s",
    ]);
  });

  test("keeps the time column for rows with empty fields", () => {
    expect(
      alignColumns([
        ["1 finding", "7 turns", "12k tokens", "~$0.15", "43s"],
        ["running", "", "", "", "1m 09s"],
      ]),
    ).toEqual([
      "1 finding   7 turns   12k tokens   ~$0.15      43s",
      "running                                     1m 09s",
    ]);
  });

  test("right-aligns counts in the result column so the nouns line up", () => {
    expect(
      alignColumns([
        ["14 findings", "", "129k tokens", "~$0.04", ""],
        ["1 finding", "7 turns", "16.5k tokens", "~$0.01", "31s"],
        ["running", "", "", "", "5s"],
      ]),
    ).toEqual([
      "14 findings              129k tokens   ~$0.04",
      " 1 finding    7 turns   16.5k tokens   ~$0.01   31s",
      "running                                          5s",
    ]);
  });

  test("drops columns that are empty in every row, and returns rows without cells as empty", () => {
    expect(alignColumns([["running", "", "", "", "5s"], undefined])).toEqual(["running   5s", ""]);
  });
});
