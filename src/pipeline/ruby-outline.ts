import { parsePrism } from "@ruby/prism/src/parsePrism.js";
import {
  CallNode,
  ClassNode,
  ConstantPathNode,
  ConstantReadNode,
  DefNode,
  InstanceVariableReadNode,
  LocalVariableReadNode,
  ModuleNode,
  SelfNode,
  type Node,
} from "@ruby/prism";

// Reads the definitions and calls in a Ruby file with Prism, Ruby's own parser, compiled to WebAssembly.

export type RubyDefinition = {
  name: string;
  // AutoAssignment::AssignmentService, Conversation#assignee_type, or Conversation.build for a class method.
  qualifiedName: string;
  kind: "class" | "module" | "method";
  startLine: number;
  endLine: number;
};

export type RubyCall = {
  name: string;
  // The receiver as written, such as conversation, @inbox or Channel::TwilioSms. Absent for a call on self.
  receiver?: string;
  line: number;
};

export type RubyOutline = { definitions: RubyDefinition[]; calls: RubyCall[] };

const METHOD_NAME = /^[a-z_]\w*[?!]?$/;

// Prism only calls WASI to start up and to fill random bytes. It opens no files, so stubs stand in for a WASI runtime.
function wasiStubs(memory: () => WebAssembly.Memory): Record<string, (...args: number[]) => number> {
  const BAD_DESCRIPTOR = 8;
  return {
    fd_close: () => 0,
    fd_prestat_get: () => BAD_DESCRIPTOR,
    fd_prestat_dir_name: () => BAD_DESCRIPTOR,
    fd_seek: () => 0,
    fd_write: () => 0,
    proc_exit: (code) => {
      throw new Error(`prism exited with code ${code}`);
    },
    random_get: (pointer, length) => {
      crypto.getRandomValues(new Uint8Array(memory().buffer, pointer, length));
      return 0;
    },
  };
}

function constantName(node: Node | null): string | undefined {
  if (node instanceof ConstantReadNode) return node.name;
  if (node instanceof ConstantPathNode) {
    const parent = node.parent ? constantName(node.parent) : "";
    return parent === undefined || node.name === null ? undefined : parent ? `${parent}::${node.name}` : node.name;
  }
  return undefined;
}

function receiverText(node: Node | null): string | undefined {
  if (!node || node instanceof SelfNode) return undefined;
  if (node instanceof LocalVariableReadNode || node instanceof InstanceVariableReadNode) return node.name;
  if (node instanceof CallNode) {
    const inner = receiverText(node.receiver);
    return node.receiver && !inner ? undefined : inner ? `${inner}.${node.name}` : node.name;
  }
  return constantName(node);
}

function outlineOf(root: Node): RubyOutline {
  const definitions: RubyDefinition[] = [];
  const calls: RubyCall[] = [];
  const visit = (node: Node, owner: string) => {
    let scope = owner;
    if (node instanceof ClassNode || node instanceof ModuleNode) {
      const written = constantName(node.constantPath) ?? node.name;
      scope = owner ? `${owner}::${written}` : written;
      definitions.push({
        name: node.name,
        qualifiedName: scope,
        kind: node instanceof ClassNode ? "class" : "module",
        startLine: node.location.startLine(),
        endLine: node.location.endLine(),
      });
    } else if (node instanceof DefNode) {
      const separator = node.receiver instanceof SelfNode ? "." : "#";
      definitions.push({
        name: node.name,
        qualifiedName: `${owner}${separator}${node.name}`,
        kind: "method",
        startLine: node.location.startLine(),
        endLine: node.location.endLine(),
      });
    }
    for (const child of node.childNodes()) if (child) visit(child, scope);
    // After the children, so a receiver's call comes before the call on it, as in the source.
    if (node instanceof CallNode && METHOD_NAME.test(node.name)) {
      const receiver = receiverText(node.receiver);
      calls.push({ name: node.name, ...(receiver ? { receiver } : {}), line: (node.messageLoc ?? node.location).startLine() });
    }
  };
  visit(root, "");
  return { definitions, calls };
}

// TODO: embed the WebAssembly file before the compiled binary uses this. The binary has no node_modules to resolve from.
export async function loadRubyOutline(): Promise<(source: string) => RubyOutline> {
  const wasmPath = Bun.resolveSync("@ruby/prism/src/prism.wasm", import.meta.dir);
  const module = await WebAssembly.compile(await Bun.file(wasmPath).arrayBuffer());
  let instance: WebAssembly.Instance | undefined;
  const memory = () => instance?.exports.memory as WebAssembly.Memory;
  instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasiStubs(memory) });
  (instance.exports._initialize as () => void)();
  const exports = instance.exports;
  return (source) => outlineOf(parsePrism(exports, new TextEncoder().encode(source)).value);
}
