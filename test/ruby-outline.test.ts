import { describe, expect, test } from "bun:test";
import { loadRubyOutline } from "../src/pipeline/ruby-outline.ts";

const outline = await loadRubyOutline();

const SOURCE = `module AutoAssignment
  class AssignmentService
    def perform
      conversation.assignee_type
      @inbox.members.find_by(id: 1) + 1
      Channel::TwilioSms.lookup
      helper
    end

    def self.build
      new
    end
  end
end

class Channel::TwilioSms
  def lookup; end
end
`;

describe("loadRubyOutline", () => {
  test("lists definitions with qualified names and line ranges", () => {
    expect(outline(SOURCE).definitions).toEqual([
      { name: "AutoAssignment", qualifiedName: "AutoAssignment", kind: "module", startLine: 1, endLine: 14 },
      {
        name: "AssignmentService",
        qualifiedName: "AutoAssignment::AssignmentService",
        kind: "class",
        startLine: 2,
        endLine: 13,
      },
      {
        name: "perform",
        qualifiedName: "AutoAssignment::AssignmentService#perform",
        kind: "method",
        startLine: 3,
        endLine: 8,
      },
      {
        name: "build",
        qualifiedName: "AutoAssignment::AssignmentService.build",
        kind: "method",
        startLine: 10,
        endLine: 12,
      },
      { name: "TwilioSms", qualifiedName: "Channel::TwilioSms", kind: "class", startLine: 16, endLine: 18 },
      { name: "lookup", qualifiedName: "Channel::TwilioSms#lookup", kind: "method", startLine: 17, endLine: 17 },
    ]);
  });

  test("lists named method calls with their receivers and lines, and skips operators", () => {
    expect(outline(SOURCE).calls).toEqual([
      { name: "conversation", line: 4 },
      { name: "assignee_type", receiver: "conversation", line: 4 },
      { name: "members", receiver: "@inbox", line: 5 },
      { name: "find_by", receiver: "@inbox.members", line: 5 },
      { name: "lookup", receiver: "Channel::TwilioSms", line: 6 },
      { name: "helper", line: 7 },
      { name: "new", line: 11 },
    ]);
  });

  test("does not throw on code with syntax errors", () => {
    expect(() => outline("def broken(\n  call_it")).not.toThrow();
  });
});
