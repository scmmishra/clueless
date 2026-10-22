import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changedDefinitions,
  definedConstants,
  findMethodDefinitions,
  findReferences,
  parseDiff,
  pickDefinitions,
  removedDefinitions,
  renderChangeMap,
  sameFileDefinitions,
  usedNames,
} from "../src/pipeline/change-map.ts";
import type { RubyDefinition } from "../src/pipeline/ruby-outline.ts";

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
+it { Verify::Thing.find_channel(params[:SpecOnly]) }
`;

function definition(qualifiedName: string, startLine: number, endLine: number, kind: RubyDefinition["kind"] = "method") {
  const name = qualifiedName.split(/::|#|\./).pop() ?? qualifiedName;
  return { name, qualifiedName, kind, startLine, endLine };
}

describe("parseDiff", () => {
  test("records the added and removed lines of each file with their line numbers", () => {
    const files = parseDiff(DIFF);
    expect(files.map((file) => file.path)).toEqual(["app/concerns/verify.rb", "app/services/lookup.rb", "spec/verify_spec.rb"]);
    expect(files[0]?.added.map((line) => line.number)).toEqual([1, 2, 3, 4]);
    expect(files[1]?.added).toEqual([{ number: 4, text: "    keep_going" }]);
    expect(files[1]?.removed).toEqual([
      { number: 4, text: "  def self.gone?" },
      { number: 5, text: "    URI::InvalidURIError" },
    ]);
  });

  test("keeps the path of a deleted file", () => {
    const files = parseDiff("diff --git a/app/old.rb b/app/old.rb\ndeleted file mode 100644\n--- a/app/old.rb\n+++ /dev/null\n@@ -1 +0,0 @@\n-def old_method\n");
    expect(files).toEqual([{ path: "app/old.rb", added: [], removed: [{ number: 1, text: "def old_method" }] }]);
  });
});

describe("changedDefinitions", () => {
  test("takes the innermost definition around each changed line", () => {
    const definitions = [
      definition("Lookup", 1, 10, "class"),
      definition("Lookup#keep", 3, 5),
      definition("Lookup#other", 7, 9),
    ];
    expect(changedDefinitions(definitions, [4, 4, 1]).map((d) => d.qualifiedName)).toEqual(["Lookup#keep", "Lookup"]);
  });
});

describe("removedDefinitions", () => {
  test("lists base definitions that the branch file no longer has, by qualified name", () => {
    const base = [definition("Lookup#keep", 3, 5), definition("Lookup.gone?", 6, 8)];
    const head = [definition("Lookup#keep", 3, 4), definition("Other.gone?", 9, 9)];
    expect(removedDefinitions(base, head).map((d) => d.qualifiedName)).toEqual(["Lookup.gone?"]);
  });
});

describe("usedNames", () => {
  test("collects namespaced constants and request keys from changed source lines", () => {
    expect(usedNames(parseDiff(DIFF))).toEqual({
      constants: ["Channel::TwilioSms", "URI::InvalidURIError"],
      params: ["MessagingServiceSid"],
    });
  });
});

describe("pickDefinitions", () => {
  const sites = [
    { path: "app/models/conversation.rb", line: 40 },
    { path: "enterprise/app/models/enterprise/conversation.rb", line: 12 },
    { path: "app/models/message.rb", line: 8 },
    { path: "app/models/contact.rb", line: 9 },
  ];

  test("takes only definitions in the file named after a plain variable receiver", () => {
    expect(pickDefinitions({ name: "assignee_type", receiver: "@conversation", line: 1 }, sites)).toEqual(sites.slice(0, 2));
    expect(pickDefinitions({ name: "id", receiver: "channel", line: 1 }, sites.slice(0, 1))).toEqual([]);
  });

  test("takes only definitions in a constant receiver's autoload file", () => {
    const constantSites = [{ path: "app/services/twilio/media_download_service.rb", line: 5 }, ...sites];
    const call = { name: "perform", receiver: "Twilio::MediaDownloadService", line: 1 };
    expect(pickDefinitions(call, constantSites)).toEqual(constantSites.slice(0, 1));
    expect(pickDefinitions({ name: "download", receiver: "Down", line: 1 }, sites)).toEqual([]);
  });

  test("skips chained receivers", () => {
    expect(pickDefinitions({ name: "lock", receiver: "inbox.conversations", line: 1 }, sites.slice(0, 1))).toEqual([]);
  });

  test("leaves calls on self to the same-file lookup", () => {
    expect(pickDefinitions({ name: "helper", line: 1 }, sites.slice(0, 1))).toEqual([]);
  });
});

describe("sameFileDefinitions", () => {
  test("finds methods the changed lines call on self, defined elsewhere in the file and not changed", () => {
    const definitions = [definition("Lookup#keep", 3, 5), definition("Lookup#helper", 7, 9), definition("Lookup#other", 11, 12)];
    const calls = [
      { name: "helper", line: 4 },
      { name: "keep", line: 4 },
      { name: "find_by", receiver: "Channel", line: 4 },
    ];
    expect(sameFileDefinitions(definitions, calls, [definitions[0]!]).map((d) => d.qualifiedName)).toEqual(["Lookup#helper"]);
  });
});

describe("renderChangeMap", () => {
  test("lists each section, caps hits per name and shows definitions with their code", () => {
    const hits = Array.from({ length: 10 }, (_, i) => ({ path: "app/a.rb", line: i + 1, text: `call_it ${i}` }));
    const text = renderChangeMap({
      removed: [{ name: "gone", references: [{ path: "app/b.rb", line: 3, text: "gone()" }] }],
      reliedOn: [
        {
          call: "conversation.assignee_type",
          path: "app/models/conversation.rb",
          startLine: 40,
          endLine: 42,
          code: ["def assignee_type", "  'User' if assignee_id.present?", "end"],
          truncated: false,
        },
      ],
      changed: [],
      used: [{ name: "call_it", references: hits }],
      omitted: 1,
    });
    expect(text).toContain("### Removed definitions that other code still references\n\n- `gone` (1 hit)\n  - app/b.rb:3  gone()");
    expect(text).toContain(
      "### Definitions the change relies on\n\n- `conversation.assignee_type` at app/models/conversation.rb:40-42\n\n    def assignee_type\n      'User' if assignee_id.present?\n    end",
    );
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
    for (const folder of ["app/models/channel", "spec", "lib", "vendor/down"]) await mkdir(join(dir, folder), { recursive: true });
    await Bun.write(join(dir, "app/models/channel/twilio_sms.rb"), "class Channel::TwilioSms\n  def find_channel\n  end\nend\n");
    await Bun.write(join(dir, "app/caller.rb"), "class Caller\n  def run\n    Channel::TwilioSms.new.find_channel\n  end\nend\n");
    await Bun.write(join(dir, "app/lookup.rb"), "Channel::TwilioSms.find_channel\n");
    await Bun.write(join(dir, "spec/lookup_spec.rb"), "Channel::TwilioSms.new.find_channel\ndef find_channel; end\n");
    await Bun.write(join(dir, "app/errors.rb"), "class Error < StandardError\n  def self.wrap!(e)\n  end\nend\n");
    await Bun.write(join(dir, "lib/hooks.rb"), "module Webhooks::Twilio\nend\n");
    await Bun.write(join(dir, "vendor/down/error.rb"), "module Down\n  class Error\n  end\nend\n");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("definedConstants keeps constants the repository defines by file path or qualified name", async () => {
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

  test("findMethodDefinitions finds def lines outside tests, including class methods and bang names", async () => {
    const sites = await findMethodDefinitions(dir, ["find_channel", "wrap!", "missing"]);
    expect(sites.get("find_channel")).toEqual([{ path: "app/models/channel/twilio_sms.rb", line: 2 }]);
    expect(sites.get("wrap!")).toEqual([{ path: "app/errors.rb", line: 2 }]);
    expect(sites.get("missing")).toEqual([]);
  });
});
