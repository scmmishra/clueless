import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  candidateNames,
  definedConstants,
  findReferences,
  parseDiff,
  renderChangeMap,
} from "../src/pipeline/change-map.ts";

const DIFF = `diff --git a/app/concerns/verify.rb b/app/concerns/verify.rb
new file mode 100644
--- /dev/null
+++ b/app/concerns/verify.rb
@@ -0,0 +1,4 @@
+module Verify
+  def find_channel
+    Channel::TwilioSms.find_by(sid: params[:MessagingServiceSid])
+  end
diff --git a/app/services/lookup.rb b/app/services/lookup.rb
--- a/app/services/lookup.rb
+++ b/app/services/lookup.rb
@@ -3,4 +3,3 @@ class Lookup
   def keep
-  def self.gone?
-    URI::InvalidURIError
+    keep_going
   end
diff --git a/spec/verify_spec.rb b/spec/verify_spec.rb
--- a/spec/verify_spec.rb
+++ b/spec/verify_spec.rb
@@ -1 +1 @@
-def spec_helper_gone
+it { Verify::Thing.find_channel }
`;

describe("parseDiff", () => {
  test("records the added and removed lines of each file", () => {
    const files = parseDiff(DIFF);
    expect(files.map((file) => file.path)).toEqual(["app/concerns/verify.rb", "app/services/lookup.rb", "spec/verify_spec.rb"]);
    expect(files[0]?.added).toHaveLength(4);
    expect(files[1]?.added).toEqual(["    keep_going"]);
    expect(files[1]?.removed).toEqual(["  def self.gone?", "    URI::InvalidURIError"]);
  });

  test("keeps the path of a deleted file", () => {
    const files = parseDiff("diff --git a/app/old.rb b/app/old.rb\ndeleted file mode 100644\n--- a/app/old.rb\n+++ /dev/null\n@@ -1 +0,0 @@\n-def old_method\n");
    expect(files).toEqual([{ path: "app/old.rb", added: [], removed: ["def old_method"] }]);
  });
});

describe("candidateNames", () => {
  test("splits Ruby definitions into changed and removed, and collects constants and request keys", () => {
    expect(candidateNames(parseDiff(DIFF))).toEqual({
      changed: ["Verify", "find_channel"],
      removed: ["gone?"],
      constants: ["Channel::TwilioSms", "URI::InvalidURIError"],
      params: ["MessagingServiceSid"],
    });
  });
});

describe("renderChangeMap", () => {
  test("lists removed, changed and used names with their hits, and caps hits per name", () => {
    const hits = Array.from({ length: 10 }, (_, i) => ({ path: "app/a.rb", line: i + 1, text: `call_it ${i}` }));
    const text = renderChangeMap({
      removed: [{ name: "gone", references: [{ path: "app/b.rb", line: 3, text: "gone()" }] }],
      changed: [],
      used: [{ name: "call_it", references: hits }],
      omitted: 1,
    });
    expect(text).toContain("## Change map");
    expect(text).toContain("### Removed definitions that other code still references\n\n- `gone` (1 hit)\n  - app/b.rb:3  gone()");
    expect(text).toContain("### Callers of definitions the change touches\n\nNone found.");
    expect(text).toContain("- `call_it` (10 hits)");
    expect(text).toContain("  - 2 more");
    expect(text).toContain("1 more name was left out to keep the map short.");
  });
});

describe("with a repository on disk", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "clueless-change-map-"));
    await mkdir(join(dir, "app/models/channel"), { recursive: true });
    await mkdir(join(dir, "spec"), { recursive: true });
    await mkdir(join(dir, "lib"), { recursive: true });
    await mkdir(join(dir, "vendor/down"), { recursive: true });
    await Bun.write(join(dir, "app/models/channel/twilio_sms.rb"), "class Channel::TwilioSms\n  def find_channel\n  end\nend\n");
    await Bun.write(join(dir, "app/caller.rb"), "class Caller\n  def run\n    Channel::TwilioSms.new.find_channel\n  end\nend\n");
    await Bun.write(join(dir, "app/lookup.rb"), "Channel::TwilioSms.find_channel\n");
    await Bun.write(join(dir, "spec/lookup_spec.rb"), "Channel::TwilioSms.new.find_channel\n");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("definedConstants keeps constants the repository defines by file path or qualified name", async () => {
    await Bun.write(join(dir, "app/errors.rb"), "class Error < StandardError\nend\n");
    await Bun.write(join(dir, "lib/hooks.rb"), "module Webhooks::Twilio\nend\n");
    await Bun.write(join(dir, "vendor/down/error.rb"), "module Down\n  class Error\n  end\nend\n");
    expect(
      await definedConstants(dir, ["Channel::TwilioSms", "Down::Error", "URI::InvalidURIError", "Webhooks::Twilio"]),
    ).toEqual(["Channel::TwilioSms", "Webhooks::Twilio"]);
  });

  test("findReferences finds whole-word uses outside the excluded files and tests", async () => {
    const references = await findReferences(dir, ["find_channel", "Channel::TwilioSms"], new Set(["app/lookup.rb"]));
    expect(references.get("find_channel")).toEqual([
      { path: "app/caller.rb", line: 3, text: "Channel::TwilioSms.new.find_channel" },
      { path: "app/models/channel/twilio_sms.rb", line: 2, text: "def find_channel" },
    ]);
    expect(references.get("Channel::TwilioSms")).toEqual([
      { path: "app/caller.rb", line: 3, text: "Channel::TwilioSms.new.find_channel" },
      { path: "app/models/channel/twilio_sms.rb", line: 1, text: "class Channel::TwilioSms" },
    ]);
  });
});
