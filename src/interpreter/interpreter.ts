import type { Node as SyntaxNode } from "web-tree-sitter";
import { Scope } from "./scope";
import { MemoryModel, formatAddress, sizeOfType, type Address } from "../memory/memory";
import {
  applyBinaryOp,
  applyUnaryOp,
  arrayValue,
  cBool,
  comparePointers,
  defaultPointerValue,
  defaultValueForType,
  formatPointerType,
  isArray,
  isPointer,
  isScalar,
  isTruthy,
  parseCharLiteral,
  parseNumberLiteral,
  pointerValue,
  scalar,
  type CPointerType,
  type CPointerValue,
  type CScalarValue,
  type CStructPointee,
  type CType,
  type CValue,
} from "./values";
import {
  BreakSignal,
  ContinueSignal,
  InterpreterError,
  isKnownLibraryFunction,
  unsupported,
  type InputRequest,
  type InputResumeValue,
  type InterpreterStep,
  type RuntimeFrame,
  type StackFrameSnapshot,
  type StructDefinition,
  type StructFieldDefinition,
} from "./types";
import {
  extractStringLiteralText,
  parseScanfFormat,
  renderPrintf,
  type PrintfArgument,
  type ScanfSpecifier,
} from "../stdlib/stdio";

const MAX_CALL_DEPTH = 200;

/** Phase 6.2: module-level struct definitions set at program start.
 * Since struct definitions are immutable after collection, and
 * callFunction creates fresh root scopes, this global avoids threading
 * structDefs through every generator signature in the interpreter. */
let globalStructDefs: Map<string, StructDefinition> = new Map();
/** Global scope containing top-level variables and struct definitions. */
let currentGlobalScope: Scope | null = null;

type StatementResult = { kind: "normal" } | { kind: "return"; value: CValue | undefined };
const NORMAL: StatementResult = { kind: "normal" };

/** See docs/PHASE_4_1_STDIO.md → "Why generators can pause for real
 * input" for the InputResumeValue half of this; unchanged in Phase 5. */
type Step<T> = Generator<InterpreterStep, T, InputResumeValue | undefined>;

function truncate(text: string, max = 60): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > max ? `${singleLine.slice(0, max - 1)}…` : singleLine;
}

function mapPrimitiveType(text: string | undefined): CType {
  switch (text) {
    case "float":
      return "float";
    case "double":
      return "double";
    case "char":
      return "char";
    case "int":
    case "short":
    case "long":
    case "unsigned":
    case "signed":
      return "int";
    default:
      return "int";
  }
}

/**
 * Resolves a declarator (the part of a declaration after the base type)
 * into a variable name and its full type, unwrapping any number of
 * `pointer_declarator` layers recursively — `int **pptr` is two layers,
 * each adding one level of pointer-to. Returns null for declarator
 * shapes Codevi doesn't support (arrays, function pointers). Verified
 * against the real grammar (plain int, single-star, and double-star
 * declarators, with and without initializers) before writing this, the
 * same way earlier phases verified field names — see
 * docs/PHASE_5_POINTERS.md → "Declarator resolution".
 */
/** Phase 6: extended result to include array metadata when the
 * declarator is an array_declarator. `arraySize` is set only for array
 * declarators; everything else leaves it undefined. */
interface ResolvedDeclarator {
  name: string;
  type: CType | CPointerType | CStructPointee;
  arraySize?: number;
  dimensions?: number[];
  pointerDimensions?: number[];
}

function unwrapParenthesizedDeclarator(node: SyntaxNode): SyntaxNode {
  let current = node;
  while (current.type === "parenthesized_declarator") {
    const inner = namedChildren(current)[0];
    if (!inner) break;
    current = inner;
  }
  return current;
}

function resolveDeclarator(node: SyntaxNode, baseType: CType | CStructPointee): ResolvedDeclarator | null {
  if (node.type === "identifier" || node.type === "field_identifier") {
    return { name: node.text, type: baseType };
  }
  if (node.type === "parenthesized_declarator") {
    const inner = namedChildren(node)[0];
    return inner ? resolveDeclarator(inner, baseType) : null;
  }
  if (node.type === "pointer_declarator") {
    const inner = node.childForFieldName("declarator");
    if (!inner) return null;
    const resolved = resolveDeclarator(inner, baseType);
    if (!resolved) return null;
    return { ...resolved, type: { kind: "pointer", pointee: resolved.type } };
  }
  // Phase 6: array declarators — int arr[3]; int arr[2][3]; struct Node *arr[3];
  // P1.2: pointer-to-array declarators — int (*ptr)[3]; int (*ptr)[2][3];
  if (node.type === "array_declarator") {
    const inner = node.childForFieldName("declarator");
    const sizeNode = node.childForFieldName("size");
    if (!inner) return null;
    const resolved = resolveDeclarator(inner, baseType);
    if (!resolved) return null;
    let size = 0;
    if (sizeNode && sizeNode.type === "number_literal") {
      size = parseInt(sizeNode.text, 10);
    }
    const isPointerToArray =
      (inner.type === "parenthesized_declarator" &&
        unwrapParenthesizedDeclarator(inner).type === "pointer_declarator") ||
      resolved.pointerDimensions !== undefined;
    if (isPointerToArray) {
      return {
        name: resolved.name,
        type: resolved.type,
        pointerDimensions: [...(resolved.pointerDimensions ?? []), size],
      };
    }
    const dimensions = resolved.dimensions
      ? [...resolved.dimensions, size]
      : resolved.arraySize !== undefined
        ? [resolved.arraySize, size]
        : size > 0
          ? [size]
          : undefined;
    const totalSlots = dimensions ? dimensions.reduce((acc, d) => acc * (d > 0 ? d : 1), 1) : 0;
    return {
      name: resolved.name,
      type: resolved.type,
      arraySize: totalSlots > 0 ? totalSlots : undefined,
      dimensions,
    };
  }
  return null;
}

function formatCType(t: CType | CPointerType | CStructPointee): string {
  if (typeof t === "string") return t;
  if (t.kind === "struct") return `struct ${t.name}`;
  return `${formatCType(t.pointee)}*`;
}

function pointerTypesCompatible(
  expected: CType | CPointerType | CStructPointee,
  actual: CType | CPointerType | CStructPointee,
): boolean {
  if (typeof expected === "string" && typeof actual === "string") {
    return expected === actual;
  }
  if (typeof expected !== "string" && typeof actual !== "string") {
    if (expected.kind === "struct" && actual.kind === "struct") {
      return expected.name === actual.name;
    }
    if (expected.kind === "pointer" && actual.kind === "pointer") {
      return pointerTypesCompatible(expected.pointee, actual.pointee);
    }
  }
  return false;
}

function defaultForResolvedType(type: CType | CPointerType | CStructPointee): CValue {
  if (typeof type === "string") return defaultValueForType(type);
  if (type.kind === "struct") return scalar("int", 0); // struct variables aren't first-class values; placeholder
  return defaultPointerValue(type.pointee);
}

function formatValue(value: CValue): string {
  if (value.kind === "pointer") {
    return value.target ? formatAddress(value.target) : "NULL";
  }
  if (value.kind === "array") {
    const elemStr = formatCType(value.elementType);
    if (value.dimensions && value.dimensions.length > 1) {
      return `${elemStr}${value.dimensions.map((d) => `[${d}]`).join("")}`;
    }
    return `${elemStr}[${value.length}]`;
  }
  if (value.type === "char") return `'${String.fromCharCode(value.value)}'`;
  return String(value.value);
}

function namedChildren(node: SyntaxNode): SyntaxNode[] {
  return node.namedChildren.filter((child): child is SyntaxNode => child !== null);
}

interface UnwrappedFunctionDeclarator {
  name: string | null;
  paramListNode: SyntaxNode | null;
  isPointer: boolean;
  pointerDepth: number;
}

/** Unwraps pointer_declarator, parenthesized_declarator, and function_declarator
 * to extract the function's identifier, its parameter list, and pointer return depth. */
function unwrapFunctionDeclarator(node: SyntaxNode | null): UnwrappedFunctionDeclarator {
  if (!node) return { name: null, paramListNode: null, isPointer: false, pointerDepth: 0 };
  let curr: SyntaxNode = node;
  let isPointer = false;
  let pointerDepth = 0;

  while (curr) {
    if (curr.type === "function_declarator") {
      const innerDecl = curr.childForFieldName("declarator");
      const paramList = curr.childForFieldName("parameters");
      let name: string | null = null;
      if (innerDecl) {
        if (innerDecl.type === "identifier") {
          name = innerDecl.text;
        } else {
          const innerUnwrapped = unwrapFunctionDeclarator(innerDecl);
          name = innerUnwrapped.name;
          if (innerUnwrapped.isPointer) {
            isPointer = true;
            pointerDepth += innerUnwrapped.pointerDepth;
          }
        }
      }
      return {
        name,
        paramListNode: paramList,
        isPointer,
        pointerDepth,
      };
    }
    if (curr.type === "pointer_declarator") {
      isPointer = true;
      pointerDepth++;
      const next = curr.childForFieldName("declarator");
      if (!next) break;
      curr = next;
    } else if (curr.type === "parenthesized_declarator") {
      const next = curr.namedChildren[0];
      if (!next) break;
      curr = next;
    } else if (curr.type === "identifier") {
      return { name: curr.text, paramListNode: null, isPointer, pointerDepth };
    } else {
      break;
    }
  }
  return { name: null, paramListNode: null, isPointer, pointerDepth };
}

function parseFunctionReturnType(
  fnNode: SyntaxNode,
  pointerDepth: number,
): CType | CPointerType | CStructPointee | "void" {
  const typeNode = fnNode.childForFieldName("type");
  const typeText = typeNode?.text;
  if (typeText === "void" && pointerDepth === 0) return "void";

  let baseType: CType | CStructPointee;
  if (typeNode?.type === "struct_specifier") {
    const structName = typeNode.childForFieldName("name")?.text ?? "unknown";
    baseType = { kind: "struct", name: structName };
  } else {
    baseType = mapPrimitiveType(typeText);
  }

  if (pointerDepth > 0) {
    let result: CPointerType = { kind: "pointer", pointee: baseType };
    for (let i = 1; i < pointerDepth; i++) {
      result = { kind: "pointer", pointee: result };
    }
    return result;
  }
  return baseType;
}

function functionNameOf(fnNode: SyntaxNode): string | null {
  const declarator = fnNode.childForFieldName("declarator");
  return unwrapFunctionDeclarator(declarator).name;
}

/** Collects every top-level function_definition into a name→node map,
 * top-level struct definitions, and top-level variable declarations. */
function collectFunctions(rootNode: SyntaxNode): {
  functions: Map<string, SyntaxNode>;
  structDefs: Map<string, StructDefinition>;
  globalDeclarations: SyntaxNode[];
} {
  const functions = new Map<string, SyntaxNode>();
  const structDefs = new Map<string, StructDefinition>();
  const globalDeclarations: SyntaxNode[] = [];

  for (const child of namedChildren(rootNode)) {
    if (child.type === "function_definition") {
      const name = functionNameOf(child);
      if (name) functions.set(name, child);
    }
    if (child.type === "type_definition") {
      const structSpec = findStructSpecifier(child);
      if (structSpec) {
        const def = parseStructDefinition(structSpec, structDefs);
        if (def) structDefs.set(def.name, def);
      }
    }
    if (child.type === "declaration") {
      const structSpec = findStructSpecifier(child);
      if (structSpec) {
        const def = parseStructDefinition(structSpec, structDefs);
        if (def) structDefs.set(def.name, def);
      }
      const hasVariableDeclarator = namedChildren(child).some((c) =>
        c.type === "init_declarator" ||
        c.type === "identifier" ||
        c.type === "pointer_declarator" ||
        c.type === "array_declarator"
      );
      if (hasVariableDeclarator) {
        globalDeclarations.push(child);
      }
    }
    if (child.type === "struct_specifier") {
      const def = parseStructDefinition(child, structDefs);
      if (def) structDefs.set(def.name, def);
    }
  }
  return { functions, structDefs, globalDeclarations };
}

/** Phase 6.2: finds a struct_specifier with a field_declaration_list
 * inside a declaration or type_definition node. */
function findStructSpecifier(node: SyntaxNode): SyntaxNode | null {
  for (const child of namedChildren(node)) {
    if (child.type === "struct_specifier" && child.childForFieldName("body")) {
      return child;
    }
  }
  return null;
}

/** Phase 6.2: parses a struct_specifier AST node into a StructDefinition.
 * Handles self-referential pointers (e.g. `struct Node *next`) by
 * looking up the struct name in `knownStructs` — the struct is
 * pre-registered by name before its fields are resolved so that
 * self-references don't cause infinite recursion. */
function parseStructDefinition(
  structSpec: SyntaxNode,
  knownStructs: Map<string, StructDefinition>,
): StructDefinition | null {
  const nameNode = structSpec.childForFieldName("name");
  if (!nameNode) return null;
  const structName = nameNode.text;

  const bodyNode = structSpec.childForFieldName("body");
  if (!bodyNode) return null; // forward declaration only, no body

  // Pre-register a placeholder so self-referential fields resolve
  const placeholder: StructDefinition = { name: structName, fields: [], slotCount: 0, byteSize: 0 };
  knownStructs.set(structName, placeholder);

  const fields: StructFieldDefinition[] = [];
  let slotOffset = 0;
  let totalByteSize = 0;

  for (const fieldDecl of namedChildren(bodyNode)) {
    if (fieldDecl.type !== "field_declaration") continue;
    const fieldTypeNode = fieldDecl.childForFieldName("type");
    if (!fieldTypeNode) continue;

    // Check for pointer declarator — e.g. `struct Node *next` or `int *ptr`
    const fieldDeclaratorNode = fieldDecl.childForFieldName("declarator");
    if (!fieldDeclaratorNode) continue;

    let fieldName: string;
    let fieldType: CType | CPointerType | CStructPointee;
    let fieldByteSize: number;
    let arraySize: number | undefined;
    let dimensions: number[] | undefined;
    let fieldSlotCount = 1;

    if (fieldTypeNode.type === "struct_specifier") {
      const refName = fieldTypeNode.childForFieldName("name")?.text;
      if (refName) {
        const refStruct: CStructPointee = { kind: "struct", name: refName };
        const resolved = resolveDeclarator(fieldDeclaratorNode, refStruct);
        if (resolved) {
          fieldName = resolved.name;
          fieldType = resolved.type;
          arraySize = resolved.arraySize;
          dimensions = resolved.dimensions;
          if (typeof resolved.type !== "string" && resolved.type.kind === "pointer") {
            fieldByteSize = 4 * (resolved.arraySize ?? 1);
            fieldSlotCount = resolved.arraySize ?? 1;
          } else {
            const refDef = knownStructs.get(refName);
            const singleByteSize = refDef?.byteSize ?? 4;
            const singleSlotCount = refDef?.slotCount ?? 1;
            fieldByteSize = singleByteSize * (resolved.arraySize ?? 1);
            fieldSlotCount = singleSlotCount * (resolved.arraySize ?? 1);
          }
        } else {
          fieldName = fieldDeclaratorNode.text;
          fieldType = refStruct;
          const refDef = knownStructs.get(refName);
          fieldByteSize = refDef?.byteSize ?? 4;
          fieldSlotCount = refDef?.slotCount ?? 1;
        }
      } else {
        continue; // unnamed struct type in field — skip
      }
    } else {
      const baseType = mapPrimitiveType(fieldTypeNode.text);
      const resolved = resolveDeclarator(fieldDeclaratorNode, baseType);
      if (resolved) {
        fieldName = resolved.name;
        fieldType = resolved.type;
        arraySize = resolved.arraySize;
        dimensions = resolved.dimensions;
        if (resolved.arraySize !== undefined) {
          fieldSlotCount = resolved.arraySize;
          fieldByteSize = sizeOfType(baseType) * resolved.arraySize;
        } else if (typeof resolved.type !== "string" && resolved.type.kind === "pointer") {
          fieldByteSize = 4;
        } else {
          fieldByteSize = sizeOfType(baseType);
        }
      } else {
        const isPointerField = fieldDeclaratorNode.type === "pointer_declarator";
        if (isPointerField) {
          const innerDecl = fieldDeclaratorNode.childForFieldName("declarator");
          fieldName = innerDecl?.text ?? fieldDeclaratorNode.text.replace(/^\*+/, "");
          fieldType = { kind: "pointer", pointee: baseType };
          fieldByteSize = 4;
        } else {
          fieldName = fieldDeclaratorNode.text;
          fieldType = baseType;
          fieldByteSize = sizeOfType(baseType);
        }
      }
    }

    fields.push({
      name: fieldName,
      type: fieldType,
      slotOffset,
      byteSize: fieldByteSize,
      arraySize,
      dimensions,
    });
    slotOffset += fieldSlotCount;
    totalByteSize += fieldByteSize;
  }

  const def: StructDefinition = {
    name: structName,
    fields,
    slotCount: slotOffset,
    byteSize: totalByteSize,
  };
  // Update the placeholder in-place
  Object.assign(placeholder, def);
  return def;
}

function buildFrameSnapshot(frame: RuntimeFrame, callDepth: number): StackFrameSnapshot {
  const merged = frame.currentScope.snapshot(currentGlobalScope);
  const addresses = frame.currentScope.snapshotAddresses(currentGlobalScope);
  const parameters: Record<string, CValue> = {};
  const locals: Record<string, CValue> = {};
  for (const [name, value] of Object.entries(merged)) {
    if (frame.parameterNames.includes(name)) parameters[name] = value;
    else locals[name] = value;
  }
  const structVarNames = frame.currentScope.getStructVarNames();
  return {
    functionName: frame.functionName,
    callDepth,
    line: frame.currentNode.startPosition.row,
    parameters,
    locals,
    addresses,
    structVarNames,
  };
}

function makeStep(
  node: SyntaxNode,
  kind: InterpreterStep["kind"],
  callStack: RuntimeFrame[],
  scope: Scope,
  description: string,
  extra?: { output?: string; inputRequest?: InputRequest },
): InterpreterStep {
  const top = callStack[callStack.length - 1];
  if (top) {
    top.currentNode = node;
    top.currentScope = scope;
  }
  const stack = callStack.map((frame, index) => buildFrameSnapshot(frame, index + 1));
  const topSnapshot = stack[stack.length - 1];
  /** Phase 6.1: capture step-scoped memory accesses before resetting
   * the step boundary for the next statement. */
  const stepAccesses = scope.memory.getStepAccesses();
  scope.memory.markStepStart();
  const globals = currentGlobalScope ? currentGlobalScope.snapshot() : undefined;
  const globalAddresses = currentGlobalScope ? currentGlobalScope.snapshotAddresses() : undefined;
  const globalStructVarNames = currentGlobalScope ? currentGlobalScope.getStructVarNames() : undefined;
  const structDefs: Record<string, StructDefinition> = {};
  for (const [k, v] of globalStructDefs) structDefs[k] = v;
  Object.assign(structDefs, scope.getAllStructDefs());
  return {
    node,
    kind,
    functionName: top?.functionName ?? "?",
    callDepth: callStack.length,
    description,
    variables: topSnapshot ? { ...topSnapshot.parameters, ...topSnapshot.locals } : {},
    callStack: stack,
    memory: scope.memory,
    stepAccesses,
    globals,
    globalAddresses,
    structDefs,
    globalStructVarNames,
    ...extra,
  };
}

function* emitOutput(node: SyntaxNode, callStack: RuntimeFrame[], scope: Scope, text: string): Step<void> {
  yield makeStep(node, "output", callStack, scope, `Output: ${truncate(text, 40)}`, { output: text });
}

function* requestInput(
  node: SyntaxNode,
  callStack: RuntimeFrame[],
  scope: Scope,
  specifier: ScanfSpecifier,
  source: string,
): Step<CValue> {
  const resume = yield makeStep(node, "input-request", callStack, scope, source, { inputRequest: { specifier, source } });
  if (!resume || resume.cancelled) {
    throw new InterpreterError("Input was cancelled", node);
  }
  return resume.value;
}

function extractScanfTargetName(node: SyntaxNode): string | null {
  if (node.type !== "pointer_expression") return null;
  if (node.childForFieldName("operator")?.text !== "&") return null;
  const argument = node.childForFieldName("argument");
  if (!argument || argument.type !== "identifier") return null;
  return argument.text;
}

// ---------------------------------------------------------------------
// Standard I/O (Phase 4.1, unchanged)
// ---------------------------------------------------------------------

function* callPrintf(
  node: SyntaxNode,
  argNodes: SyntaxNode[],
  scope: Scope,
  functions: Map<string, SyntaxNode>,
  callStack: RuntimeFrame[],
): Step<CValue> {
  if (argNodes.length === 0) throw new InterpreterError("printf() requires a format string", node);
  const formatNode = argNodes[0];
  if (formatNode.type !== "string_literal") {
    throw new InterpreterError("printf()'s first argument must be a string literal", node);
  }
  const formatText = extractStringLiteralText(formatNode);

  const printfArgs: PrintfArgument[] = [];
  for (const argNode of argNodes.slice(1)) {
    if (argNode.type === "string_literal") {
      printfArgs.push({ kind: "string", text: extractStringLiteralText(argNode) });
    } else {
      const value = yield* evaluate(argNode, scope, functions, callStack);
      if (isPointer(value)) {
        printfArgs.push({ kind: "pointer", value });
      } else if (isArray(value)) {
        throw new InterpreterError("printf() doesn't support array arguments directly — use a loop to print elements", argNode);
      } else {
        printfArgs.push({ kind: "value", value });
      }
    }
  }

  let text: string;
  try {
    text = renderPrintf(formatText, printfArgs);
  } catch (error) {
    throw new InterpreterError(error instanceof Error ? error.message : String(error), node);
  }
  yield* emitOutput(node, callStack, scope, text);
  return scalar("int", text.length);
}

function* callPuts(node: SyntaxNode, argNodes: SyntaxNode[], scope: Scope, callStack: RuntimeFrame[]): Step<CValue> {
  if (argNodes.length !== 1) throw new InterpreterError("puts() takes exactly one argument", node);
  const argNode = argNodes[0];
  const text =
    argNode.type === "string_literal"
      ? extractStringLiteralText(argNode)
      : unsupported(argNode, "puts() only supports a string literal written directly in the call — Codevi has no string variable type yet");
  yield* emitOutput(node, callStack, scope, `${text}\n`);
  return scalar("int", 0);
}

function* callPutchar(
  node: SyntaxNode,
  argNodes: SyntaxNode[],
  scope: Scope,
  functions: Map<string, SyntaxNode>,
  callStack: RuntimeFrame[],
): Step<CValue> {
  if (argNodes.length !== 1) throw new InterpreterError("putchar() takes exactly one argument", node);
  const value = yield* evaluate(argNodes[0], scope, functions, callStack);
  if (isPointer(value)) throw new InterpreterError("putchar() expects a character, not a pointer", argNodes[0]);
  if (isArray(value)) throw new InterpreterError("putchar() expects a character, not an array", argNodes[0]);
  yield* emitOutput(node, callStack, scope, String.fromCharCode(value.value));
  return scalar("int", value.value);
}

function* callScanf(node: SyntaxNode, argNodes: SyntaxNode[], scope: Scope, callStack: RuntimeFrame[]): Step<CValue> {
  if (argNodes.length === 0) throw new InterpreterError("scanf() requires a format string", node);
  const formatNode = argNodes[0];
  if (formatNode.type !== "string_literal") {
    throw new InterpreterError("scanf()'s first argument must be a string literal", node);
  }
  const formatText = extractStringLiteralText(formatNode);

  let specifiers: ScanfSpecifier[];
  try {
    specifiers = parseScanfFormat(formatText);
  } catch (error) {
    throw new InterpreterError(error instanceof Error ? error.message : String(error), node);
  }

  const targetNodes = argNodes.slice(1);
  if (targetNodes.length < specifiers.length) {
    throw new InterpreterError(
      `scanf() format string "${formatText}" expects ${specifiers.length} argument(s) but only ${targetNodes.length} were given`,
      node,
    );
  }

  let matched = 0;
  for (let i = 0; i < specifiers.length; i++) {
    const specifier = specifiers[i];
    const targetNode = targetNodes[i];
    const variableName = extractScanfTargetName(targetNode);
    if (!variableName) {
      unsupported(targetNode, "scanf() arguments must be &variable — the address of a simple, already-declared variable");
    }
    const value = yield* requestInput(node, callStack, scope, specifier, `scanf("${formatText}", &${variableName})`);
    scope.assign(variableName, value);
    matched++;
  }
  return scalar("int", matched);
}

function* callGetchar(node: SyntaxNode, scope: Scope, callStack: RuntimeFrame[]): Step<CValue> {
  const value = yield* requestInput(node, callStack, scope, "c", "getchar()");
  return scalar("int", value.kind === "scalar" ? value.value : 0);
}

// ---------------------------------------------------------------------
// Dynamic memory (Phase 5)
// ---------------------------------------------------------------------

/**
 * Recognizes the `N * sizeof(TYPE)` idiom structurally in the AST,
 * rather than trying to reverse-engineer element size from a raw
 * number after evaluation — see docs/PHASE_5_POINTERS.md → "How malloc
 * infers element size" for why. Falls back to "one opaque block" when
 * the argument doesn't match a recognized shape, which is always safe
 * (dereferencing still works) even though pointer arithmetic across it
 * won't be meaningful.
 */
function inferAllocationShape(sizeNode: SyntaxNode, totalUnits: number): { slotCount: number; elementType: CType } {
  if (sizeNode.type === "sizeof_expression") {
    return { slotCount: 1, elementType: sizeofElementType(sizeNode) };
  }
  if (sizeNode.type === "binary_expression" && sizeNode.childForFieldName("operator")?.text === "*") {
    const left = sizeNode.childForFieldName("left")!;
    const right = sizeNode.childForFieldName("right")!;
    const sizeofSide = left.type === "sizeof_expression" ? left : right.type === "sizeof_expression" ? right : null;
    if (sizeofSide) {
      const elementType = sizeofElementType(sizeofSide);
      const elementSize = sizeOfType(elementType);
      const slotCount = Math.max(1, Math.round(totalUnits / elementSize));
      return { slotCount, elementType };
    }
  }
  return { slotCount: 1, elementType: "int" };
}

function sizeofElementType(sizeofNode: SyntaxNode): CType {
  const typeDescriptor = sizeofNode.childForFieldName("type");
  const typeName = typeDescriptor?.childForFieldName("type")?.text;
  return mapPrimitiveType(typeName);
}

function sizeOfElementType(t: CType | CPointerType | CStructPointee, scope: Scope): number {
  if (typeof t === "string") return sizeOfType(t);
  if (t.kind === "pointer") return 4;
  return scope.lookupStruct(t.name)?.byteSize ?? sizeOfType("int");
}

/** Phase 6.2: checks if a sizeof or type_descriptor node refers to a non-pointer struct type. */
function sizeofStructName(node: SyntaxNode): string | null {
  const typeDescriptor = node.type === "type_descriptor" ? node : node.childForFieldName("type");
  if (!typeDescriptor) return null;
  // `sizeof(struct Student *)` has an abstract_pointer_declarator — it's a pointer, not a struct.
  const declarator = typeDescriptor.childForFieldName("declarator");
  if (declarator?.type === "abstract_pointer_declarator") return null;
  const typeChild = typeDescriptor.childForFieldName("type");
  if (typeChild?.type === "struct_specifier") {
    return typeChild.childForFieldName("name")?.text ?? null;
  }
  for (const child of namedChildren(typeDescriptor)) {
    if (child.type === "abstract_pointer_declarator") return null;
    if (child.type === "struct_specifier") {
      return child.childForFieldName("name")?.text ?? null;
    }
  }
  return null;
}

/** P1.5: checks if a sizeof or type_descriptor node refers to a pointer type (e.g. `sizeof(struct Student *)` or `sizeof(int *)`). */
function sizeofPointerPointee(node: SyntaxNode): CType | CPointerType | CStructPointee | null {
  const typeDescriptor = node.type === "type_descriptor" ? node : node.childForFieldName("type");
  if (!typeDescriptor) return null;
  let declarator = typeDescriptor.childForFieldName("declarator");
  if (!declarator) {
    declarator = namedChildren(typeDescriptor).find((c) => c.type === "abstract_pointer_declarator") ?? null;
  }
  if (!declarator || declarator.type !== "abstract_pointer_declarator") return null;

  const typeChild = typeDescriptor.childForFieldName("type") ?? namedChildren(typeDescriptor)[0];
  let base: CType | CPointerType | CStructPointee;
  if (typeChild?.type === "struct_specifier") {
    const name = typeChild.childForFieldName("name")?.text;
    if (!name) return null;
    base = { kind: "struct", name };
  } else {
    base = mapPrimitiveType(typeChild?.text);
  }

  // Handle multi-level pointers like `sizeof(int **)`
  let current: SyntaxNode | null = declarator;
  let depth = 0;
  while (current && current.type === "abstract_pointer_declarator") {
    depth++;
    current = current.childForFieldName("declarator") ?? namedChildren(current).find((c) => c.type === "abstract_pointer_declarator") ?? null;
  }
  let result: CType | CPointerType | CStructPointee = base;
  for (let i = 1; i < depth; i++) {
    result = { kind: "pointer", pointee: result };
  }
  return result;
}

function inferStructAllocation(
  sizeNode: SyntaxNode,
  totalBytes: number,
  scope: Scope,
): { structName: string; count: number; def: StructDefinition } | null {
  if (sizeNode.type === "sizeof_expression") {
    const structName = sizeofStructName(sizeNode);
    if (!structName) return null;
    const def = scope.lookupStruct(structName);
    return def ? { structName, count: 1, def } : null;
  }
  if (sizeNode.type === "binary_expression" && sizeNode.childForFieldName("operator")?.text === "*") {
    const left = sizeNode.childForFieldName("left")!;
    const right = sizeNode.childForFieldName("right")!;
    const sizeofSide =
      left.type === "sizeof_expression" ? left : right.type === "sizeof_expression" ? right : null;
    if (sizeofSide) {
      const structName = sizeofStructName(sizeofSide);
      if (!structName) return null;
      const def = scope.lookupStruct(structName);
      if (!def) return null;
      const count = Math.max(1, Math.round(totalBytes / def.byteSize));
      return { structName, count, def };
    }
  }
  return null;
}

function inferPointerArrayAllocation(
  sizeNode: SyntaxNode,
  totalBytes: number,
): { pointee: CType | CPointerType | CStructPointee; count: number } | null {
  if (sizeNode.type === "sizeof_expression") {
    const pointee = sizeofPointerPointee(sizeNode);
    return pointee ? { pointee, count: 1 } : null;
  }
  if (sizeNode.type === "binary_expression" && sizeNode.childForFieldName("operator")?.text === "*") {
    const left = sizeNode.childForFieldName("left")!;
    const right = sizeNode.childForFieldName("right")!;
    const sizeofSide =
      left.type === "sizeof_expression" ? left : right.type === "sizeof_expression" ? right : null;
    if (sizeofSide) {
      const pointee = sizeofPointerPointee(sizeofSide);
      if (!pointee) return null;
      const count = Math.max(1, Math.round(totalBytes / sizeOfType("int")));
      return { pointee, count };
    }
  }
  return null;
}

function initializeHeapStructSlots(
  address: Address,
  def: StructDefinition,
  count: number,
  memory: MemoryModel,
  startIndex = 0,
): void {
  for (let idx = startIndex; idx < count; idx++) {
    const baseSlot = idx * def.slotCount;
    for (const field of def.fields) {
      const elemCount = field.arraySize ?? 1;
      const fieldDefault =
        typeof field.type === "string"
          ? defaultValueForType(field.type)
          : field.type.kind === "pointer"
            ? defaultPointerValue(field.type.pointee)
            : defaultValueForType("int");
      for (let i = 0; i < elemCount; i++) {
        const slotAddr = { ...address, slot: baseSlot + field.slotOffset + i };
        memory.write(slotAddr, fieldDefault);
        const fieldLabel = elemCount > 1 ? `${field.name}[${i}]` : field.name;
        memory.setLabel(slotAddr, count > 1 ? `[${idx}].${fieldLabel}` : fieldLabel);
      }
    }
  }
}

function* evaluateSizeof(node: SyntaxNode, scope: Scope, functions: Map<string, SyntaxNode>, callStack: RuntimeFrame[]): Step<CValue> {
  const typeDescriptor = node.childForFieldName("type");
  if (typeDescriptor) {
    // P1.5: sizeof(struct Node *) or sizeof(int *) -> pointer size
    if (sizeofPointerPointee(node)) {
      return scalar("int", sizeOfType("int"));
    }
    // Phase 6.2: sizeof(struct Node)
    const structName = sizeofStructName(node);
    if (structName) {
      const def = scope.lookupStruct(structName);
      if (def) return scalar("int", def.byteSize);
      throw new InterpreterError(`sizeof: unknown struct "${structName}"`, node);
    }
    return scalar("int", sizeOfType(sizeofElementType(node)));
  }
  const valueNode = node.childForFieldName("value");
  if (!valueNode) throw new InterpreterError("sizeof requires a type or expression", node);
  const inner = valueNode.type === "parenthesized_expression" ? (namedChildren(valueNode)[0] ?? valueNode) : valueNode;
  if (inner.type === "identifier") {
    const rawVal = scope.lookup(inner.text);
    if (rawVal && rawVal.kind === "array") {
      return scalar("int", sizeOfElementType(rawVal.elementType, scope) * rawVal.length);
    }
  }
  const evaluated = yield* evaluate(inner, scope, functions, callStack);
  if (evaluated.kind === "pointer") {
    if (evaluated.dimensions && evaluated.dimensions.length > 0) {
      const totalUnits = evaluated.dimensions.reduce((a, b) => a * b, 1);
      return scalar("int", sizeOfType("int") * totalUnits);
    }
    return scalar("int", sizeOfType("int")); // pointer size, simulated
  }
  if (evaluated.kind === "array") return scalar("int", sizeOfElementType(evaluated.elementType, scope) * evaluated.length);
  return scalar("int", sizeOfType(evaluated.type));
}

function* callMalloc(node: SyntaxNode, argNodes: SyntaxNode[], scope: Scope, functions: Map<string, SyntaxNode>, callStack: RuntimeFrame[]): Step<CValue> {
  if (argNodes.length !== 1) throw new InterpreterError("malloc() takes exactly one argument (a size in bytes)", node);
  const sizeValue = yield* evaluate(argNodes[0], scope, functions, callStack);
  if (isPointer(sizeValue)) throw new InterpreterError("malloc()'s argument must be a number of bytes", argNodes[0]);
  if (isArray(sizeValue)) throw new InterpreterError("malloc()'s argument must be a number of bytes, not an array", argNodes[0]);
  if (sizeValue.value <= 0) {
    throw new InterpreterError(`malloc() requires a positive size (got ${sizeValue.value})`, argNodes[0]);
  }

  // Phase 6.2 & P1.4: check if malloc argument is sizeof(struct ...) or n * sizeof(struct ...)
  const structAlloc = inferStructAllocation(argNodes[0], sizeValue.value, scope);
  if (structAlloc) {
    const { structName, count, def } = structAlloc;
    const totalSlots = count * def.slotCount;
    const elemSize = Math.max(1, Math.round(def.byteSize / def.slotCount));
    const address = scope.memory.allocateHeap(totalSlots, elemSize, "malloc", defaultValueForType("int"));
    initializeHeapStructSlots(address, def, count, scope.memory);
    yield makeStep(node, "statement", callStack, scope, `malloc: allocated ${count * def.byteSize} bytes at ${formatAddress(address)}`);
    const structPtr: CStructPointee = { kind: "struct", name: structName };
    return pointerValue(structPtr, address);
  }

  // P1.5: check if malloc argument is n * sizeof(T *) (dynamic pointer array)
  const ptrAlloc = inferPointerArrayAllocation(argNodes[0], sizeValue.value);
  if (ptrAlloc) {
    const { pointee, count } = ptrAlloc;
    const address = scope.memory.allocateHeap(count, sizeOfType("int"), "malloc", defaultPointerValue(pointee));
    for (let i = 0; i < count; i++) {
      scope.memory.setLabel({ ...address, slot: i }, `[${i}]`);
    }
    yield makeStep(node, "statement", callStack, scope, `malloc: allocated ${count * sizeOfType("int")} bytes at ${formatAddress(address)}`);
    return pointerValue({ kind: "pointer", pointee }, address);
  }

  const { slotCount, elementType } = inferAllocationShape(argNodes[0], sizeValue.value);
  let address: Address;
  try {
    address = scope.memory.allocateHeap(slotCount, sizeOfType(elementType), "malloc", defaultValueForType(elementType));
  } catch (error) {
    throw new InterpreterError(error instanceof Error ? error.message : String(error), node);
  }
  yield makeStep(node, "statement", callStack, scope, `malloc: allocated ${slotCount * sizeOfType(elementType)} bytes at ${formatAddress(address)}`);
  return pointerValue(elementType, address);
}

function* callCalloc(node: SyntaxNode, argNodes: SyntaxNode[], scope: Scope, functions: Map<string, SyntaxNode>, callStack: RuntimeFrame[]): Step<CValue> {
  if (argNodes.length !== 2) throw new InterpreterError("calloc() takes exactly two arguments (count, element size)", node);
  const countValue = yield* evaluate(argNodes[0], scope, functions, callStack);
  const sizeArgValue = yield* evaluate(argNodes[1], scope, functions, callStack);
  if (isPointer(countValue)) throw new InterpreterError("calloc()'s first argument must be a count", argNodes[0]);
  if (isArray(countValue)) throw new InterpreterError("calloc()'s first argument must be a count, not an array", argNodes[0]);
  if (isPointer(sizeArgValue)) throw new InterpreterError("calloc()'s second argument must be a size", argNodes[1]);
  if (isArray(sizeArgValue)) throw new InterpreterError("calloc()'s second argument must be a size, not an array", argNodes[1]);
  if (countValue.value <= 0) {
    throw new InterpreterError(`calloc() requires a positive element count (got ${countValue.value})`, argNodes[0]);
  }
  const sizeArgNode = argNodes[1];
  // P1.4: calloc(n, sizeof(struct Type))
  const structName = sizeArgNode.type === "sizeof_expression" ? sizeofStructName(sizeArgNode) : null;
  if (structName) {
    const def = scope.lookupStruct(structName);
    if (def) {
      const count = countValue.value;
      const elemSize = Math.max(1, Math.round(def.byteSize / def.slotCount));
      const address = scope.memory.allocateHeap(count * def.slotCount, elemSize, "calloc", defaultValueForType("int"));
      initializeHeapStructSlots(address, def, count, scope.memory);
      yield makeStep(node, "statement", callStack, scope, `calloc: allocated ${count} × ${def.byteSize} bytes (zero-initialized) at ${formatAddress(address)}`);
      return pointerValue({ kind: "struct", name: structName }, address);
    }
  }
  // P1.5: calloc(n, sizeof(T *))
  const ptrPointee = sizeArgNode.type === "sizeof_expression" ? sizeofPointerPointee(sizeArgNode) : null;
  if (ptrPointee) {
    const count = countValue.value;
    const address = scope.memory.allocateHeap(count, sizeOfType("int"), "calloc", defaultPointerValue(ptrPointee));
    for (let i = 0; i < count; i++) {
      scope.memory.setLabel({ ...address, slot: i }, `[${i}]`);
    }
    yield makeStep(node, "statement", callStack, scope, `calloc: allocated ${count} × ${sizeOfType("int")} bytes (zero-initialized) at ${formatAddress(address)}`);
    return pointerValue({ kind: "pointer", pointee: ptrPointee }, address);
  }

  // Infer element type from sizeof() if present, otherwise use the
  // numeric size value to determine the type.
  const elementType = sizeArgNode.type === "sizeof_expression" ? sizeofElementType(sizeArgNode) : "int";
  const elementSize = sizeArgNode.type === "sizeof_expression" ? sizeOfType(elementType) : sizeArgValue.value;
  let address: Address;
  try {
    // calloc zero-initializes — defaultValueForType already produces 0.
    address = scope.memory.allocateHeap(countValue.value, elementSize, "calloc", defaultValueForType(elementType));
  } catch (error) {
    throw new InterpreterError(error instanceof Error ? error.message : String(error), node);
  }
  yield makeStep(node, "statement", callStack, scope, `calloc: allocated ${countValue.value} × ${elementSize} bytes (zero-initialized) at ${formatAddress(address)}`);
  return pointerValue(elementType, address);
}

function* callRealloc(node: SyntaxNode, argNodes: SyntaxNode[], scope: Scope, functions: Map<string, SyntaxNode>, callStack: RuntimeFrame[]): Step<CValue> {
  if (argNodes.length !== 2) throw new InterpreterError("realloc() takes exactly two arguments (pointer, new size)", node);
  const pointerArg = yield* evaluate(argNodes[0], scope, functions, callStack);
  const sizeValue = yield* evaluate(argNodes[1], scope, functions, callStack);
  if (!isPointer(pointerArg)) throw new InterpreterError("realloc()'s first argument must be a pointer", argNodes[0]);
  if (isPointer(sizeValue)) throw new InterpreterError("realloc()'s second argument must be a number of bytes", argNodes[1]);
  if (isArray(sizeValue)) throw new InterpreterError("realloc()'s second argument must be a number of bytes, not an array", argNodes[1]);

  const structAlloc = inferStructAllocation(argNodes[1], sizeValue.value, scope);
  const ptrAlloc = structAlloc ? null : inferPointerArrayAllocation(argNodes[1], sizeValue.value);
  const fallbackShape = inferAllocationShape(argNodes[1], sizeValue.value);
  const slotCount = structAlloc
    ? structAlloc.count * structAlloc.def.slotCount
    : ptrAlloc
      ? ptrAlloc.count
      : fallbackShape.slotCount;
  const elementSize = structAlloc
    ? Math.max(1, Math.round(structAlloc.def.byteSize / structAlloc.def.slotCount))
    : sizeOfType(ptrAlloc ? "int" : fallbackShape.elementType);
  const resultPointee: CType | CPointerType | CStructPointee = structAlloc
    ? { kind: "struct", name: structAlloc.structName }
    : ptrAlloc
      ? { kind: "pointer", pointee: ptrAlloc.pointee }
      : pointerArg.pointerType.pointee;
  const fillVal = ptrAlloc
    ? defaultPointerValue(ptrAlloc.pointee)
    : defaultValueForType(structAlloc ? "int" : fallbackShape.elementType);

  const oldTarget = pointerArg.target;

  // realloc(NULL, size) is equivalent to malloc(size) per the C standard.
  if (oldTarget === null) {
    if (!isScalar(sizeValue) || sizeValue.value <= 0) {
      throw new InterpreterError(`realloc() requires a positive size`, argNodes[1]);
    }
    let newAddress: Address;
    try {
      newAddress = scope.memory.allocateHeap(slotCount, elementSize, "realloc", fillVal);
    } catch (error) {
      throw new InterpreterError(error instanceof Error ? error.message : String(error), node);
    }
    if (structAlloc) {
      initializeHeapStructSlots(newAddress, structAlloc.def, structAlloc.count, scope.memory);
    } else if (ptrAlloc) {
      for (let i = 0; i < ptrAlloc.count; i++) scope.memory.setLabel({ ...newAddress, slot: i }, `[${i}]`);
    }
    yield makeStep(node, "statement", callStack, scope, `realloc(NULL, ...): allocated ${slotCount * elementSize} bytes at ${formatAddress(newAddress)}`);
    return pointerValue(resultPointee, newAddress);
  }

  const oldValues = scope.memory.slotValues(oldTarget);
  const oldAllocation = scope.memory.getAllocation(oldTarget);
  const oldSize = oldAllocation ? oldAllocation.byteSize : 0;

  let newAddress: Address;
  try {
    scope.memory.free(oldTarget);
    newAddress = scope.memory.allocateHeap(slotCount, elementSize, "realloc", fillVal);
  } catch (error) {
    throw new InterpreterError(error instanceof Error ? error.message : String(error), node);
  }
  if (structAlloc) {
    initializeHeapStructSlots(newAddress, structAlloc.def, structAlloc.count, scope.memory);
  } else if (ptrAlloc) {
    for (let i = 0; i < ptrAlloc.count; i++) scope.memory.setLabel({ ...newAddress, slot: i }, `[${i}]`);
  }
  // Preserve overlapping contents, matching real realloc's copy-on-grow/shrink behavior.
  for (let i = 0; i < Math.min(oldValues.length, slotCount); i++) {
    scope.memory.write({ ...newAddress, slot: i }, oldValues[i]);
  }
  yield makeStep(node, "statement", callStack, scope, `realloc: resized ${formatAddress(oldTarget)} (${oldSize}B) → ${formatAddress(newAddress)} (${slotCount * elementSize}B)`);
  return pointerValue(resultPointee, newAddress);
}

function* callFree(node: SyntaxNode, argNodes: SyntaxNode[], scope: Scope, functions: Map<string, SyntaxNode>, callStack: RuntimeFrame[]): Step<CValue> {
  if (argNodes.length !== 1) throw new InterpreterError("free() takes exactly one argument", node);
  const value = yield* evaluate(argNodes[0], scope, functions, callStack);
  if (!isPointer(value)) throw new InterpreterError("free()'s argument must be a pointer", argNodes[0]);
  if (value.target === null) {
    // free(NULL) is explicitly a documented no-op in real C.
    return scalar("int", 0);
  }
  try {
    scope.memory.free(value.target);
  } catch (error) {
    throw new InterpreterError(error instanceof Error ? error.message : String(error), node);
  }
  yield makeStep(node, "statement", callStack, scope, `free: released ${formatAddress(value.target)}`);
  return scalar("int", 0);
}

/** Ensures `address` is within active allocation/array bounds before reading or writing through a pointer.
 * One-past pointers (`slot === slotCount`) may be formed by pointer arithmetic, but must not be dereferenced. */
function assertDereferenceInBounds(address: Address, scope: Scope, node: SyntaxNode): void {
  if (address.space === "heap") {
    const allocation = scope.memory.getAllocation(address);
    if (!allocation || !allocation.active) {
      throw new InterpreterError(`Use after free: ${formatAddress(address)} was already freed`, node);
    }
    if (address.slot < 0 || address.slot >= allocation.slotCount) {
      throw new InterpreterError(
        `Pointer dereference outside the bounds of the allocated block (${allocation.slotCount} element(s))`,
        node,
      );
    }
    return;
  }
  const stackArr = scope.memory.getStackArray(address);
  if (stackArr && (address.slot < 0 || address.slot >= stackArr.slotCount)) {
    throw new InterpreterError(
      `Pointer dereference outside the bounds of the array (${stackArr.slotCount} element(s))`,
      node,
    );
  }
}

/** Reads through a pointer, with the checks that make dereference
 * safe-to-fail-loudly rather than a silent wrong answer or a crash: not
 * NULL, points at an active in-bounds location (rejecting one-past and freed). */
function dereference(pointer: CPointerValue, scope: Scope, node: SyntaxNode): CValue {
  if (pointer.target === null) {
    throw new InterpreterError("Null pointer dereference", node);
  }
  assertDereferenceInBounds(pointer.target, scope, node);
  // Phase 6.2: if the pointer points to a multidimensional array (e.g. *matrix where matrix is 2D),
  // dereferencing it produces a pointer to the subarray with reduced dimensions (a row slice).
  if (pointer.dimensions && pointer.dimensions.length > 1) {
    scope.memory.recordDereference(pointer.target);
    return {
      ...pointer,
      dimensions: pointer.dimensions.slice(1),
    };
  }
  // P0.2: dereferencing a struct pointer (`*ptr`) yields a struct lvalue (represented as a struct-typed pointer to its storage)
  if (typeof pointer.pointerType.pointee !== "string" && pointer.pointerType.pointee.kind === "struct") {
    scope.memory.recordDereference(pointer.target);
    return pointerValue(pointer.pointerType.pointee, pointer.target);
  }
  scope.memory.recordDereference(pointer.target);
  return scope.memory.read(pointer.target);
}

function pointerStride(pointer: CPointerValue, scope: Scope): number {
  const dimStride =
    !pointer.dimensions || pointer.dimensions.length <= 1
      ? 1
      : pointer.dimensions.slice(1).reduce((acc, d) => acc * (d > 0 ? d : 1), 1);
  if (typeof pointer.pointerType.pointee !== "string" && pointer.pointerType.pointee.kind === "struct") {
    const structDef = scope.lookupStruct(pointer.pointerType.pointee.name);
    return (structDef?.slotCount ?? 1) * dimStride;
  }
  return dimStride;
}

/** Pointer arithmetic (`ptr + n`, `ptr++`). Phase 6 extends this to
 * work on stack arrays as well as heap allocations — both use the same
 * slot model, so bounds checking is identical.
 *
 * Phase 5.2 hardening: validates integer offsets, checks use-after-free
 * on freed heap blocks, and provides clear safety diagnostics. */
function pointerArithmetic(pointer: CPointerValue, offset: number, scope: Scope, node: SyntaxNode): CPointerValue {
  if (pointer.target === null) {
    throw new InterpreterError("Pointer arithmetic on a NULL pointer", node);
  }
  if (!Number.isInteger(offset)) {
    throw new InterpreterError("Pointer arithmetic requires an integer offset", node);
  }
  const stride = pointerStride(pointer, scope);
  const newSlot = pointer.target.slot + offset * stride;

  if (pointer.target.space === "heap") {
    const allocation = scope.memory.getAllocation(pointer.target);
    if (!allocation || !allocation.active) {
      throw new InterpreterError(
        `Use after free: pointer arithmetic on ${formatAddress(pointer.target)} which was already freed`,
        node,
      );
    }
    if (newSlot < 0 || newSlot > allocation.slotCount) {
      throw new InterpreterError(
        `Pointer arithmetic moved outside the bounds of the allocated block (${allocation.slotCount} element(s))`,
        node,
      );
    }
    return { ...pointer, target: { ...pointer.target, slot: newSlot } };
  }

  // Phase 6: stack arrays
  const stackArr = scope.memory.getStackArray(pointer.target);
  if (stackArr) {
    if (newSlot < 0 || newSlot > stackArr.slotCount) {
      throw new InterpreterError(
        `Pointer arithmetic moved outside the bounds of the array (${stackArr.slotCount} element(s))`,
        node,
      );
    }
    return { ...pointer, target: { ...pointer.target, slot: newSlot } };
  }

  // Single stack variable — no array, nowhere to move
  throw new InterpreterError(
    "Pointer arithmetic is only supported on pointers into arrays or heap-allocated blocks — a pointer to a single variable has nowhere else to move to",
    node,
  );
}

// ---------------------------------------------------------------------
// Core interpreter
// ---------------------------------------------------------------------

export function* interpretProgram(rootNode: SyntaxNode): Step<CValue | undefined> {
  const { functions, structDefs, globalDeclarations } = collectFunctions(rootNode);
  globalStructDefs = structDefs;
  const mainFn = functions.get("main");
  if (!mainFn) {
    throw new InterpreterError('No "main" function found', rootNode);
  }
  const memory = new MemoryModel();
  const globalScope = new Scope(null, memory);
  currentGlobalScope = globalScope;

  for (const [structName, def] of structDefs) {
    globalScope.defineStruct(structName, def);
  }

  // Execute top-level global variable declarations in globalScope
  for (const declNode of globalDeclarations) {
    yield makeStep(declNode, "statement", [], globalScope, truncate(declNode.text));
    yield* executeDeclaration(declNode, globalScope, functions, []);
  }

  const result = yield* callFunction(mainFn, [], functions, [], memory, structDefs, globalScope);
  // Optional leak report (Phase 5 brief: "Memory leaks... at program
  // end, optional if feasible") — surfaced as part of the final step's
  // description rather than a thrown error, since a leak isn't a crash.
  const leaks = memory.allAllocations().filter((allocation) => allocation.active);
  if (leaks.length > 0) {
    const summary = leaks.map((leak) => formatAddress(leak.address)).join(", ");
    yield makeStep(rootNode, "output", [], globalScope, "", {
      output: `\n[${leaks.length} heap block(s) never freed: ${summary}]\n`,
    });
  }
  return result;
}

function* callFunction(
  fnNode: SyntaxNode,
  args: CValue[],
  functions: Map<string, SyntaxNode>,
  callStack: RuntimeFrame[],
  memory: MemoryModel,
  structDefs?: Map<string, StructDefinition>,
  globalScope?: Scope | null,
): Step<CValue | undefined> {
  if (callStack.length >= MAX_CALL_DEPTH) {
    throw new InterpreterError(`Maximum call depth (${MAX_CALL_DEPTH}) exceeded — likely unbounded recursion`, fnNode);
  }

  const declarator = fnNode.childForFieldName("declarator");
  const unwrapped = unwrapFunctionDeclarator(declarator);
  const name = unwrapped.name ?? functionNameOf(fnNode) ?? "?";
  const paramListNode = unwrapped.paramListNode;
  const returnType = parseFunctionReturnType(fnNode, unwrapped.pointerDepth);

  const parentScope = globalScope ?? currentGlobalScope;
  const scope = new Scope(parentScope, memory);
  // Phase 6.2: propagate struct definitions into the function's scope
  if (structDefs) {
    for (const [structName, def] of structDefs) {
      scope.defineStruct(structName, def);
    }
  }
  const paramNodes = paramListNode
    ? namedChildren(paramListNode).filter((n) => n.type === "parameter_declaration")
    : [];
  const activeParamNodes = paramNodes.filter((p) => p.text.trim() !== "void");

  const resolvedParams = activeParamNodes.map((paramNode) => {
    const typeNode = paramNode.childForFieldName("type");
    const declaratorNode = paramNode.childForFieldName("declarator");
    if (!declaratorNode) return null;
    if (typeNode?.type === "struct_specifier") {
      const structName = typeNode.childForFieldName("name")?.text;
      if (!structName) return null;
      return resolveDeclarator(declaratorNode, { kind: "struct", name: structName });
    }
    const baseType = mapPrimitiveType(typeNode?.text);
    return resolveDeclarator(declaratorNode, baseType);
  });

  if (args.length !== resolvedParams.length) {
    throw new InterpreterError(
      `Function "${name}" expects ${resolvedParams.length} argument(s) but got ${args.length}`,
      fnNode,
    );
  }

  const parameterNames = resolvedParams.map((p) => p?.name).filter((n): n is string => !!n);

  const frame: RuntimeFrame = { functionName: name, scope, parameterNames, currentNode: fnNode, currentScope: scope };
  callStack.push(frame);

  resolvedParams.forEach((resolved, index) => {
    if (!resolved) return;
    const argVal = args[index];
    if (typeof resolved.type !== "string" && resolved.type.kind === "pointer") {
      if (argVal && isPointer(argVal)) {
        if (
          argVal.target !== null &&
          !pointerTypesCompatible(resolved.type.pointee, argVal.pointerType.pointee)
        ) {
          throw new InterpreterError(
            `Incompatible pointer argument for parameter "${resolved.name}" in "${name}": expected ${formatCType(resolved.type)}, got ${formatCType(argVal.pointerType)}`,
            fnNode,
          );
        }
        scope.declare(resolved.name, pointerValue(resolved.type.pointee, argVal.target, argVal.dimensions));
        scope.memory.recordPointerAssign(resolved.name, argVal.target);
        return;
      }
      if (argVal && isScalar(argVal) && argVal.value === 0) {
        scope.declare(resolved.name, defaultPointerValue(resolved.type.pointee));
        return;
      }
      throw new InterpreterError(
        `Incompatible argument for pointer parameter "${resolved.name}" in "${name}": expected ${formatCType(resolved.type)}`,
        fnNode,
      );
    }
    if (typeof resolved.type !== "string" && resolved.type.kind === "struct") {
      const structDef = scope.lookupStruct(resolved.type.name);
      if (!structDef) {
        throw new InterpreterError(`Unknown struct type "struct ${resolved.type.name}"`, fnNode);
      }
      if (
        !argVal ||
        !isPointer(argVal) ||
        typeof argVal.pointerType.pointee === "string" ||
        argVal.pointerType.pointee.kind !== "struct" ||
        argVal.pointerType.pointee.name !== resolved.type.name ||
        argVal.target === null
      ) {
        throw new InterpreterError(
          `Incompatible argument for struct parameter "${resolved.name}" in "${name}": expected struct ${resolved.type.name}`,
          fnNode,
        );
      }
      const copyAddr = scope.memory.allocateStackArray(
        resolved.name,
        structDef.slotCount,
        defaultValueForType("int"),
      );
      zeroInitializeStructAtAddress(structDef, copyAddr, resolved.name, scope);
      copyStructSlots(argVal.target, copyAddr, structDef.slotCount, scope.memory);
      scope.declareStruct(resolved.name, pointerValue(resolved.type, copyAddr));
      return;
    }
    scope.declare(resolved.name, argVal ?? defaultForResolvedType(resolved.type));
  });

  yield makeStep(fnNode, "call-enter", callStack, scope, `Entering function "${name}"`);

  const bodyNode = fnNode.childForFieldName("body");
  let result: StatementResult = NORMAL;
  if (bodyNode) {
    try {
      result = yield* executeBlock(bodyNode, scope, functions, callStack);
    } catch (signal) {
      if (signal instanceof BreakSignal) {
        throw new InterpreterError("break statement not within a loop or switch", fnNode);
      }
      if (signal instanceof ContinueSignal) {
        throw new InterpreterError("continue statement not within a loop", fnNode);
      }
      throw signal;
    }
  }
  const returnValue = result.kind === "return" ? result.value : undefined;

  // frame.currentScope, not the bare `scope` — the function body is
  // itself a block, so executeBlock gave it its own child scope; using
  // `scope` here would show only parameters and silently drop every
  // body-level local. Found and fixed in Phase 4.1 — see
  // docs/PHASE_4_1_STDIO.md → "A real bug this phase's tests caught".
  yield makeStep(
    fnNode,
    "call-exit",
    callStack,
    frame.currentScope,
    returnValue !== undefined ? `Returning from "${name}" with ${formatValue(returnValue)}` : `Returning from "${name}"`,
  );

  callStack.pop();
  if (returnValue !== undefined) {
    if (typeof returnType !== "string" && returnType.kind === "pointer") {
      if (isPointer(returnValue)) {
        if (
          returnValue.target !== null &&
          !pointerTypesCompatible(returnType.pointee, returnValue.pointerType.pointee)
        ) {
          throw new InterpreterError(
            `Incompatible return pointer type in "${name}": expected ${formatCType(returnType)}, got ${formatCType(returnValue.pointerType)}`,
            fnNode,
          );
        }
        return pointerValue(returnType.pointee, returnValue.target, returnValue.dimensions);
      }
      if (isScalar(returnValue) && returnValue.value === 0) {
        return defaultPointerValue(returnType.pointee);
      }
      throw new InterpreterError(
        `Incompatible return type in "${name}": expected ${formatCType(returnType)}`,
        fnNode,
      );
    }
    return returnValue;
  }
  if (returnType === "void") return undefined;
  if (typeof returnType === "string") return defaultValueForType(returnType);
  if (returnType.kind === "pointer") return defaultPointerValue(returnType.pointee);
  return undefined;
}

function* executeBlock(
  blockNode: SyntaxNode,
  parentScope: Scope,
  functions: Map<string, SyntaxNode>,
  callStack: RuntimeFrame[],
): Step<StatementResult> {
  const scope = new Scope(parentScope);
  for (const statement of namedChildren(blockNode)) {
    const result = yield* executeStatement(statement, scope, functions, callStack);
    if (result.kind === "return") return result;
  }
  return NORMAL;
}

function* executeStatement(
  node: SyntaxNode,
  scope: Scope,
  functions: Map<string, SyntaxNode>,
  callStack: RuntimeFrame[],
): Step<StatementResult> {
  switch (node.type) {
    case "compound_statement":
      return yield* executeBlock(node, scope, functions, callStack);

    case "declaration": {
      yield makeStep(node, "statement", callStack, scope, truncate(node.text));
      yield* executeDeclaration(node, scope, functions, callStack);
      return NORMAL;
    }

    case "expression_statement": {
      yield makeStep(node, "statement", callStack, scope, truncate(node.text));
      const expr = namedChildren(node)[0];
      if (expr) yield* evaluate(expr, scope, functions, callStack);
      return NORMAL;
    }

    case "if_statement": {
      yield makeStep(node, "statement", callStack, scope, `if (${truncate(unwrapParens(node.childForFieldName("condition")!).text, 40)})`);
      const conditionNode = unwrapParens(node.childForFieldName("condition")!);
      const condition = yield* evaluate(conditionNode, scope, functions, callStack);
      if (isTruthy(condition)) {
        const consequence = node.childForFieldName("consequence")!;
        return yield* executeStatement(consequence, scope, functions, callStack);
      }
      const alternative = node.childForFieldName("alternative");
      if (alternative) {
        const branch = namedChildren(alternative)[0];
        if (branch) return yield* executeStatement(branch, scope, functions, callStack);
      }
      return NORMAL;
    }

    case "while_statement": {
      const conditionNode = unwrapParens(node.childForFieldName("condition")!);
      const bodyNode = node.childForFieldName("body")!;
      while (true) {
        yield makeStep(node, "statement", callStack, scope, `while (${truncate(conditionNode.text, 40)})`);
        const condition = yield* evaluate(conditionNode, scope, functions, callStack);
        if (!isTruthy(condition)) break;
        try {
          const result = yield* executeStatement(bodyNode, scope, functions, callStack);
          if (result.kind === "return") return result;
        } catch (signal) {
          if (signal instanceof BreakSignal) break;
          if (!(signal instanceof ContinueSignal)) throw signal;
        }
      }
      return NORMAL;
    }

    case "do_statement": {
      const conditionNode = unwrapParens(node.childForFieldName("condition")!);
      const bodyNode = node.childForFieldName("body")!;
      while (true) {
        try {
          const result = yield* executeStatement(bodyNode, scope, functions, callStack);
          if (result.kind === "return") return result;
        } catch (signal) {
          if (signal instanceof BreakSignal) break;
          if (!(signal instanceof ContinueSignal)) throw signal;
        }
        yield makeStep(node, "statement", callStack, scope, `do ... while (${truncate(conditionNode.text, 40)})`);
        const condition = yield* evaluate(conditionNode, scope, functions, callStack);
        if (!isTruthy(condition)) break;
      }
      return NORMAL;
    }

    case "for_statement": {
      const forScope = new Scope(scope);
      const initNode = node.childForFieldName("initializer");
      const conditionNode = node.childForFieldName("condition");
      const updateNode = node.childForFieldName("update");
      const bodyNode = node.childForFieldName("body")!;

      if (initNode) {
        if (initNode.type === "declaration") yield* executeDeclaration(initNode, forScope, functions, callStack);
        else yield* evaluate(initNode, forScope, functions, callStack);
      }

      while (true) {
        if (conditionNode) {
          yield makeStep(node, "statement", callStack, forScope, `for-condition: ${truncate(conditionNode.text, 40)}`);
          const condition = yield* evaluate(conditionNode, forScope, functions, callStack);
          if (!isTruthy(condition)) break;
        }
        try {
          const result = yield* executeStatement(bodyNode, forScope, functions, callStack);
          if (result.kind === "return") return result;
        } catch (signal) {
          if (signal instanceof BreakSignal) break;
          if (!(signal instanceof ContinueSignal)) throw signal;
        }
        if (updateNode) {
          yield makeStep(node, "statement", callStack, forScope, `for-update: ${truncate(updateNode.text, 40)}`);
          yield* evaluate(updateNode, forScope, functions, callStack);
        }
      }
      return NORMAL;
    }

    case "return_statement": {
      yield makeStep(node, "statement", callStack, scope, truncate(node.text));
      const exprNode = namedChildren(node)[0];
      const value = exprNode ? yield* evaluate(exprNode, scope, functions, callStack) : undefined;
      return { kind: "return", value };
    }

    case "break_statement":
      yield makeStep(node, "statement", callStack, scope, "break;");
      throw new BreakSignal();

    case "continue_statement":
      yield makeStep(node, "statement", callStack, scope, "continue;");
      throw new ContinueSignal();

    case "switch_statement": {
      const conditionNode = unwrapParens(node.childForFieldName("condition")!);
      const bodyNode = node.childForFieldName("body");
      if (!bodyNode) return NORMAL;

      yield makeStep(node, "statement", callStack, scope, `switch (${truncate(conditionNode.text, 40)})`);
      const conditionValue = yield* evaluate(conditionNode, scope, functions, callStack);
      if (conditionValue.kind !== "scalar") {
        throw new InterpreterError("switch condition must have integer type", conditionNode);
      }

      const switchScope = new Scope(scope);

      // Collect all case/default statements in the switch body
      const rawChildren = bodyNode.type === "compound_statement" ? namedChildren(bodyNode) : [bodyNode];

      const caseStatements: SyntaxNode[] = [];
      for (const child of rawChildren) {
        if (child.type === "case_statement") {
          caseStatements.push(child);
        } else if (child.type === "declaration") {
          yield* executeDeclaration(child, switchScope, functions, callStack);
        }
      }

      if (caseStatements.length === 0) {
        return NORMAL;
      }

      // Evaluate case labels and find start point
      let matchedIndex = -1;
      let defaultIndex = -1;
      const seenValues = new Set<number>();

      for (let i = 0; i < caseStatements.length; i++) {
        const caseStmt = caseStatements[i];
        const valNode = caseStmt.childForFieldName("value");
        if (valNode) {
          const val = yield* evaluate(valNode, switchScope, functions, callStack);
          if (val.kind !== "scalar") {
            throw new InterpreterError("case label must have integer type", valNode);
          }
          if (seenValues.has(val.value)) {
            throw new InterpreterError(`duplicate case value '${val.value}'`, valNode);
          }
          seenValues.add(val.value);

          if (matchedIndex === -1 && val.value === conditionValue.value) {
            matchedIndex = i;
          }
        } else {
          // default:
          if (defaultIndex !== -1) {
            throw new InterpreterError("multiple default labels in one switch", caseStmt);
          }
          defaultIndex = i;
        }
      }

      const startIndex = matchedIndex !== -1 ? matchedIndex : defaultIndex;
      if (startIndex === -1) {
        return NORMAL;
      }

      // Execute from startIndex to the end, supporting fallthrough
      for (let i = startIndex; i < caseStatements.length; i++) {
        const caseStmt = caseStatements[i];
        const valNode = caseStmt.childForFieldName("value");
        const caseLabel = valNode ? `case ${valNode.text}:` : "default:";
        yield makeStep(caseStmt, "statement", callStack, switchScope, caseLabel);

        const valId = valNode?.id;
        const stmts = namedChildren(caseStmt).filter((c) => valId === undefined || c.id !== valId);
        for (const stmt of stmts) {
          try {
            const result = yield* executeStatement(stmt, switchScope, functions, callStack);
            if (result.kind === "return") return result;
          } catch (signal) {
            if (signal instanceof BreakSignal) {
              return NORMAL;
            }
            throw signal;
          }
        }
      }

      return NORMAL;
    }

    case "case_statement":
      throw new InterpreterError("'case' or 'default' label not within a switch statement", node);

    case "comment":
    case "preproc_include":
    case "preproc_def":
      return NORMAL;

    default:
      unsupported(node);
  }
}

function unwrapParens(node: SyntaxNode): SyntaxNode {
  if (node.type === "parenthesized_expression") {
    const inner = namedChildren(node)[0];
    return inner ? unwrapParens(inner) : node;
  }
  return node;
}

/** Zero-initializes all slots of a struct (recursively for nested structs and array fields)
 * and sets human-readable memory cell labels. */
function zeroInitializeStructAtAddress(
  structDef: StructDefinition,
  baseAddress: Address,
  labelPrefix: string,
  scope: Scope,
): void {
  for (const field of structDef.fields) {
    const fieldAddr: Address = { ...baseAddress, slot: baseAddress.slot + field.slotOffset };
    if (typeof field.type !== "string" && field.type.kind === "struct") {
      const nestedDef = scope.lookupStruct(field.type.name);
      const count = field.arraySize ?? 1;
      const singleSlots = nestedDef?.slotCount ?? 1;
      for (let i = 0; i < count; i++) {
        const elemAddr: Address = { ...fieldAddr, slot: fieldAddr.slot + i * singleSlots };
        const elemPrefix = count > 1 ? `${labelPrefix}.${field.name}[${i}]` : `${labelPrefix}.${field.name}`;
        if (nestedDef) {
          zeroInitializeStructAtAddress(nestedDef, elemAddr, elemPrefix, scope);
        } else {
          scope.memory.writeDefault(elemAddr, defaultValueForType("int"));
          scope.memory.setLabel(elemAddr, elemPrefix);
        }
      }
      continue;
    }

    const count = field.arraySize ?? 1;
    const fieldDefault =
      typeof field.type === "string"
        ? defaultValueForType(field.type)
        : defaultPointerValue(field.type.pointee);
    for (let i = 0; i < count; i++) {
      const slotAddr: Address = { ...fieldAddr, slot: fieldAddr.slot + i };
      scope.memory.writeDefault(slotAddr, fieldDefault);
      scope.memory.setLabel(
        slotAddr,
        count > 1 ? `${labelPrefix}.${field.name}[${i}]` : `${labelPrefix}.${field.name}`,
      );
    }
  }
}

/** Decodes a C string_literal node's text (stripping quotes and basic escapes). */
function decodeStringLiteral(text: string): string {
  const inner = text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      const next = inner[++i];
      if (next === "n") out += "\n";
      else if (next === "t") out += "\t";
      else if (next === "r") out += "\r";
      else if (next === "0") out += "\0";
      else out += next;
    } else {
      out += inner[i];
    }
  }
  return out;
}

/** Copies `slotCount` contiguous memory slots from `srcAddr` to `destAddr` (shallow value copy). */
function copyStructSlots(
  srcAddr: Address,
  destAddr: Address,
  slotCount: number,
  memory: MemoryModel,
): void {
  for (let i = 0; i < slotCount; i++) {
    const srcSlot: Address = { ...srcAddr, slot: srcAddr.slot + i };
    const destSlot: Address = { ...destAddr, slot: destAddr.slot + i };
    const val = memory.read(srcSlot);
    if (memory.isInitialized(srcSlot)) {
      memory.write(destSlot, val);
    } else {
      memory.writeDefault(destSlot, val);
    }
  }
}

/** Initializes a single struct field at `fieldAddr` from an initializer expression or nested initializer_list. */
function* initializeStructField(
  field: StructFieldDefinition,
  fieldAddr: Address,
  initExpr: SyntaxNode,
  labelPrefix: string,
  scope: Scope,
  functions: Map<string, SyntaxNode>,
  callStack: RuntimeFrame[],
): Step<void> {
  if (typeof field.type !== "string" && field.type.kind === "struct") {
    const nestedDef = scope.lookupStruct(field.type.name);
    if (!nestedDef) {
      throw new InterpreterError(`Unknown struct type "struct ${field.type.name}"`, initExpr);
    }
    yield* initializeStructAtAddress(
      nestedDef,
      fieldAddr,
      initExpr,
      `${labelPrefix}.${field.name}`,
      scope,
      functions,
      callStack,
      false,
    );
    return;
  }

  if (field.arraySize !== undefined && field.type === "char" && initExpr.type === "string_literal") {
    const decoded = decodeStringLiteral(initExpr.text);
    for (let i = 0; i < field.arraySize; i++) {
      const ch = i < decoded.length ? decoded.charCodeAt(i) : 0;
      scope.memory.write({ ...fieldAddr, slot: fieldAddr.slot + i }, scalar("char", ch));
    }
    return;
  }

  if (field.arraySize !== undefined && initExpr.type === "initializer_list") {
    const elemNodes = namedChildren(initExpr);
    for (let i = 0; i < Math.min(elemNodes.length, field.arraySize); i++) {
      const elemVal = yield* evaluate(elemNodes[i], scope, functions, callStack);
      const targetVal =
        typeof field.type !== "string" && field.type.kind === "pointer" && isPointer(elemVal)
          ? pointerValue(field.type.pointee, elemVal.target)
          : elemVal;
      scope.memory.write({ ...fieldAddr, slot: fieldAddr.slot + i }, targetVal);
    }
    return;
  }

  const val = yield* evaluate(initExpr, scope, functions, callStack);
  if (typeof field.type !== "string" && field.type.kind === "pointer") {
    if (isPointer(val)) {
      scope.memory.write(fieldAddr, pointerValue(field.type.pointee, val.target));
    } else if (isScalar(val) && val.value === 0) {
      scope.memory.write(fieldAddr, pointerValue(field.type.pointee, null));
    } else {
      throw new InterpreterError(`Cannot initialize pointer field "${field.name}" with non-pointer value`, initExpr);
    }
  } else {
    scope.memory.write(fieldAddr, val);
  }
}

/** Initializes a struct at `baseAddress` (zero-initializing omitted fields, supporting positional,
 * designated, nested aggregate, and struct-copy initializers). */
function* initializeStructAtAddress(
  structDef: StructDefinition,
  baseAddress: Address,
  valueNode: SyntaxNode | null,
  labelPrefix: string,
  scope: Scope,
  functions: Map<string, SyntaxNode>,
  callStack: RuntimeFrame[],
  zeroInitFirst = true,
): Step<void> {
  if (zeroInitFirst) {
    zeroInitializeStructAtAddress(structDef, baseAddress, labelPrefix, scope);
  }
  if (!valueNode) return;

  if (valueNode.type === "initializer_list") {
    const children = namedChildren(valueNode);
    const seenDesignated = new Set<string>();
    let positionalIdx = 0;

    for (const child of children) {
      if (child.type === "initializer_pair") {
        const designatorNode = child.childForFieldName("designator");
        const valNode = child.childForFieldName("value");
        if (!designatorNode || !valNode) {
          throw new InterpreterError("Invalid designated initializer", child);
        }
        const fieldName = designatorNode.text.replace(/^\./, "").trim();
        if (seenDesignated.has(fieldName)) {
          throw new InterpreterError(
            `Duplicate designator ".${fieldName}" in initializer for struct ${structDef.name}`,
            child,
          );
        }
        seenDesignated.add(fieldName);
        const field = structDef.fields.find((f) => f.name === fieldName);
        if (!field) {
          throw new InterpreterError(
            `struct ${structDef.name} has no field named "${fieldName}"`,
            designatorNode,
          );
        }
        const fieldAddr: Address = { ...baseAddress, slot: baseAddress.slot + field.slotOffset };
        yield* initializeStructField(field, fieldAddr, valNode, labelPrefix, scope, functions, callStack);
        const idx = structDef.fields.indexOf(field);
        if (idx >= 0) positionalIdx = idx + 1;
      } else {
        if (positionalIdx >= structDef.fields.length) {
          throw new InterpreterError(
            `Too many initializers for struct ${structDef.name} (${structDef.fields.length} field(s))`,
            child,
          );
        }
        const field = structDef.fields[positionalIdx++];
        const fieldAddr: Address = { ...baseAddress, slot: baseAddress.slot + field.slotOffset };
        yield* initializeStructField(field, fieldAddr, child, labelPrefix, scope, functions, callStack);
      }
    }
    return;
  }

  // Copy-initialization from another struct expression (e.g. `struct Node copy = b;` or `= *ptr;`)
  const srcVal = yield* evaluate(valueNode, scope, functions, callStack);
  if (
    !isPointer(srcVal) ||
    typeof srcVal.pointerType.pointee === "string" ||
    srcVal.pointerType.pointee.kind !== "struct"
  ) {
    throw new InterpreterError(`Cannot initialize struct ${structDef.name} from non-struct value`, valueNode);
  }
  if (srcVal.pointerType.pointee.name !== structDef.name) {
    throw new InterpreterError(
      `Incompatible struct initialization: expected struct ${structDef.name}, got struct ${srcVal.pointerType.pointee.name}`,
      valueNode,
    );
  }
  if (srcVal.target === null) {
    throw new InterpreterError("Null pointer dereference in struct initialization", valueNode);
  }
  copyStructSlots(srcVal.target, baseAddress, structDef.slotCount, scope.memory);
}

function* executeDeclaration(
  node: SyntaxNode,
  scope: Scope,
  functions: Map<string, SyntaxNode>,
  callStack: RuntimeFrame[],
): Step<void> {
  const typeNode = node.childForFieldName("type");

  // Phase 6.2: struct definition inside a function body — e.g.
  // `struct Node { int data; struct Node *next; };`
  if (typeNode?.type === "struct_specifier" && typeNode.childForFieldName("body")) {
    const existingDefs = new Map<string, StructDefinition>(globalStructDefs);
    const def = parseStructDefinition(typeNode, existingDefs);
    if (def) {
      scope.defineStruct(def.name, def);
    }
    // If this is a bare struct definition (no variable declared), we're done
    const nonTypeChildren = namedChildren(node).filter((c) => c.id !== typeNode.id);
    if (nonTypeChildren.length === 0) return;
  }

  // Phase 6.2: check if the type is a struct reference
  const isStructType = typeNode?.type === "struct_specifier";
  const structName = isStructType ? typeNode?.childForFieldName("name")?.text : undefined;
  const baseType: CType | CStructPointee =
    isStructType && structName ? { kind: "struct", name: structName } : mapPrimitiveType(typeNode?.text);

  // Collect all declarator nodes (handles multi-variable declarations like int x = 2, y = 0;)
  const typeId = typeNode?.id;
  const declarators = namedChildren(node).filter((c) => typeId === undefined || c.id !== typeId);
  if (declarators.length === 0) {
    const fallback = node.childForFieldName("declarator");
    if (fallback) declarators.push(fallback);
    else unsupported(node, "declaration has no declarator");
  }

  for (const declarator of declarators) {
    const isInit = declarator.type === "init_declarator";
    const innerDeclarator = isInit ? declarator.childForFieldName("declarator") : declarator;
    const valueNode = isInit ? declarator.childForFieldName("value") : null;
    if (!innerDeclarator) unsupported(declarator, "missing variable name");

    const resolved = resolveDeclarator(innerDeclarator, baseType);
    if (!resolved) {
      unsupported(innerDeclarator, "only simple variables, pointers, and arrays are supported (no function pointers)");
    }

    // 1. Array declaration (primitive array, struct array, or pointer array)
    if (resolved.arraySize !== undefined) {
      if (typeof resolved.type !== "string" && resolved.type.kind === "struct") {
        // Array of structures: `struct Node arr[3];` or `struct Node arr[2] = {{1}, {2}};`
        const structDef = scope.lookupStruct(resolved.type.name);
        if (!structDef) throw new InterpreterError(`Unknown struct type "struct ${resolved.type.name}"`, node);
        const totalSlots = resolved.arraySize * structDef.slotCount;
        const baseAddress = scope.memory.allocateStackArray(
          resolved.name,
          totalSlots,
          defaultValueForType("int"),
          resolved.dimensions,
        );
        const initChildren =
          valueNode && valueNode.type === "initializer_list" ? namedChildren(valueNode) : [];
        for (let i = 0; i < resolved.arraySize; i++) {
          const elemAddr: Address = { ...baseAddress, slot: i * structDef.slotCount };
          const elemInit = i < initChildren.length ? initChildren[i] : null;
          yield* initializeStructAtAddress(
            structDef,
            elemAddr,
            elemInit,
            `${resolved.name}[${i}]`,
            scope,
            functions,
            callStack,
          );
        }
        const arrVal = arrayValue(resolved.type, baseAddress, resolved.arraySize, resolved.dimensions);
        scope.declareArray(resolved.name, arrVal);
        continue;
      }

      if (typeof resolved.type !== "string" && resolved.type.kind === "pointer") {
        // Array of pointers: `struct Node *arr[3];` or `int *arr[3];`
        const elemPointee = resolved.type.pointee;
        const baseAddress = scope.memory.allocateStackArray(
          resolved.name,
          resolved.arraySize,
          defaultPointerValue(elemPointee),
          resolved.dimensions,
        );
        if (valueNode && valueNode.type === "initializer_list") {
          const initChildren = namedChildren(valueNode);
          for (let i = 0; i < Math.min(initChildren.length, resolved.arraySize); i++) {
            const elemVal = yield* evaluate(initChildren[i], scope, functions, callStack);
            const ptrVal = isPointer(elemVal)
              ? pointerValue(elemPointee, elemVal.target)
              : defaultPointerValue(elemPointee);
            scope.memory.write({ ...baseAddress, slot: i }, ptrVal);
          }
        }
        const arrVal = arrayValue(resolved.type, baseAddress, resolved.arraySize, resolved.dimensions);
        scope.declareArray(resolved.name, arrVal);
        continue;
      }

      // Primitive array (1D or 2D)
      const primType = resolved.type;
      const baseAddress = scope.memory.allocateStackArray(
        resolved.name,
        resolved.arraySize,
        defaultValueForType(primType),
        resolved.dimensions,
      );
      if (valueNode && valueNode.type === "initializer_list") {
        const initChildren = namedChildren(valueNode);
        if (resolved.dimensions && resolved.dimensions.length === 2) {
          const [rows, cols] = resolved.dimensions;
          for (let r = 0; r < Math.min(initChildren.length, rows); r++) {
            const rowNode = initChildren[r];
            if (rowNode.type === "initializer_list") {
              const elemChildren = namedChildren(rowNode);
              for (let c = 0; c < Math.min(elemChildren.length, cols); c++) {
                const elemValue = yield* evaluate(elemChildren[c], scope, functions, callStack);
                scope.memory.write({ ...baseAddress, slot: r * cols + c }, elemValue);
              }
            } else {
              const elemValue = yield* evaluate(rowNode, scope, functions, callStack);
              scope.memory.write({ ...baseAddress, slot: r }, elemValue);
            }
          }
        } else {
          for (let i = 0; i < Math.min(initChildren.length, resolved.arraySize); i++) {
            const elemValue = yield* evaluate(initChildren[i], scope, functions, callStack);
            scope.memory.write({ ...baseAddress, slot: i }, elemValue);
          }
        }
      }
      const arrVal = arrayValue(primType, baseAddress, resolved.arraySize, resolved.dimensions);
      scope.declareArray(resolved.name, arrVal);
      continue;
    }

    // 2. Struct variable declaration: `struct Node n;` or `struct Node n = {10, NULL};`
    if (typeof resolved.type !== "string" && resolved.type.kind === "struct") {
      const structDef = scope.lookupStruct(resolved.type.name);
      if (!structDef) throw new InterpreterError(`Unknown struct type "struct ${resolved.type.name}"`, node);
      const baseAddress = scope.memory.allocateStackArray(
        resolved.name,
        structDef.slotCount,
        defaultValueForType("int"),
      );
      yield* initializeStructAtAddress(
        structDef,
        baseAddress,
        valueNode,
        resolved.name,
        scope,
        functions,
        callStack,
      );
      scope.declareStruct(resolved.name, pointerValue(resolved.type, baseAddress));
      continue;
    }

    // 3. Scalar or pointer variable declaration (`int x`, `struct Node *p`, `struct Node **pp`, `int (*p)[3]`)
    const value = valueNode
      ? yield* evaluate(valueNode, scope, functions, callStack)
      : defaultForResolvedType(resolved.type);
    const resolvedDims = (val: CPointerValue): number[] | undefined => {
      if (!resolved.pointerDimensions || resolved.pointerDimensions.length === 0) {
        return val.dimensions;
      }
      if (val.dimensions && val.dimensions.length > resolved.pointerDimensions.length) {
        return val.dimensions;
      }
      if (val.dimensions && val.dimensions.length === resolved.pointerDimensions.length) {
        return [1, ...val.dimensions];
      }
      return [1, ...resolved.pointerDimensions];
    };
    const finalValue =
      typeof resolved.type !== "string" && resolved.type.kind === "pointer" && isPointer(value)
        ? pointerValue(resolved.type.pointee, value.target, resolvedDims(value))
        : value;
    scope.declare(resolved.name, finalValue);
    if (finalValue.kind === "pointer") scope.memory.recordPointerAssign(resolved.name, finalValue.target);
  }
}

/** Performs a C shallow struct assignment from `right` to `targetAddr`,
 * validating compatible struct types and non-null source. */
function assignStructValue(
  targetStructName: string,
  targetAddr: Address,
  right: CValue,
  scope: Scope,
  node: SyntaxNode,
): CValue {
  if (
    !isPointer(right) ||
    typeof right.pointerType.pointee === "string" ||
    right.pointerType.pointee.kind !== "struct"
  ) {
    throw new InterpreterError(
      `Incompatible struct assignment: cannot assign non-struct value to struct ${targetStructName}`,
      node,
    );
  }
  if (right.pointerType.pointee.name !== targetStructName) {
    throw new InterpreterError(
      `Incompatible struct assignment: cannot assign struct ${right.pointerType.pointee.name} to struct ${targetStructName}`,
      node,
    );
  }
  if (right.target === null) {
    throw new InterpreterError("Null pointer dereference in struct assignment", node);
  }
  const structDef = scope.lookupStruct(targetStructName);
  if (!structDef) {
    throw new InterpreterError(`Unknown struct type "struct ${targetStructName}"`, node);
  }
  copyStructSlots(right.target, targetAddr, structDef.slotCount, scope.memory);
  return pointerValue({ kind: "struct", name: targetStructName }, targetAddr);
}

function* evaluate(node: SyntaxNode, scope: Scope, functions: Map<string, SyntaxNode>, callStack: RuntimeFrame[]): Step<CValue> {
  switch (node.type) {
    case "parenthesized_expression": {
      const inner = namedChildren(node)[0];
      return inner ? yield* evaluate(inner, scope, functions, callStack) : scalar("int", 0);
    }

    case "number_literal":
      return parseNumberLiteral(node.text);

    case "char_literal":
      return parseCharLiteral(node.text);

    case "sizeof_expression":
      return yield* evaluateSizeof(node, scope, functions, callStack);

    case "null":
      // Tree-sitter-c's grammar recognizes the NULL macro name as a
      // dedicated `null` node (it's special-cased in the grammar
      // despite being a macro in real C, not a keyword) — verified
      // directly rather than assumed. See docs/PHASE_5_POINTERS.md.
      return pointerValue("int", null);

    case "identifier": {
      if (node.text === "NULL") return pointerValue("int", null);
      const value = scope.lookup(node.text);
      if (value === undefined) {
        throw new InterpreterError(`Use of undeclared variable "${node.text}"`, node);
      }
      // Phase 6: array-to-pointer decay — evaluating an array name
      // produces a pointer to its first element, matching C semantics.
      if (isArray(value)) {
        return pointerValue(value.elementType, value.baseAddress, value.dimensions ?? [value.length]);
      }
      return value;
    }

    case "binary_expression": {
      const operator = node.childForFieldName("operator")?.text ?? "";
      const leftNode = node.childForFieldName("left")!;
      const rightNode = node.childForFieldName("right")!;
      const left = yield* evaluate(leftNode, scope, functions, callStack);

      if (operator === "&&" && !isTruthy(left)) return cBool(false);
      if (operator === "||" && isTruthy(left)) return cBool(true);
      const right = yield* evaluate(rightNode, scope, functions, callStack);

      if (isPointer(left) || isPointer(right)) {
        if (isPointer(left) && isPointer(right)) {
          // Pointer subtraction: p - q → integer distance (only within same block or array).
          if (operator === "-") {
            if (left.target === null || right.target === null) {
              throw new InterpreterError("Pointer subtraction involving a NULL pointer", node);
            }
            // Phase 5.2: incompatible pointer type check
            if (formatPointerType(left.pointerType) !== formatPointerType(right.pointerType)) {
              throw new InterpreterError("Invalid pointer subtraction: incompatible pointer types", node);
            }
            if (left.target.space !== right.target.space || left.target.id !== right.target.id) {
              throw new InterpreterError("Invalid pointer subtraction: both pointers must refer to the same allocation or array object", node);
            }
            if (left.target.space === "stack") {
              const stackArr = scope.memory.getStackArray(left.target);
              if (!stackArr) {
                throw new InterpreterError("Invalid pointer subtraction: both pointers must refer to the same allocation or array object", node);
              }
            } else if (left.target.space === "heap") {
              const allocation = scope.memory.getAllocation(left.target);
              if (!allocation || !allocation.active) {
                throw new InterpreterError("Invalid pointer subtraction: pointer refers to invalid or freed heap memory", node);
              }
            }
            const stride = pointerStride(left, scope);
            return scalar("int", Math.trunc((left.target.slot - right.target.slot) / stride));
          }
          // Relational comparison within same block or array.
          if (operator === "<" || operator === ">" || operator === "<=" || operator === ">=") {
            if (left.target === null || right.target === null) {
              throw new InterpreterError("Relational pointer comparison involving a NULL pointer", node);
            }
            if (left.target.space !== right.target.space || left.target.id !== right.target.id) {
              throw new InterpreterError("Relational pointer comparison is only defined between pointers into the same allocation or array", node);
            }
            const diff = left.target.slot - right.target.slot;
            if (operator === "<") return cBool(diff < 0);
            if (operator === ">") return cBool(diff > 0);
            if (operator === "<=") return cBool(diff <= 0);
            return cBool(diff >= 0); // ">="
          }
          // == and != go through comparePointers
          if (operator === "==" || operator === "!=") {
            return comparePointers(operator, left, right);
          }
          // Phase 5.2: any other binary operator between two pointers is invalid.
          if (operator === "+") {
            throw new InterpreterError("Cannot add two pointers together", node);
          }
          throw new InterpreterError(`Invalid pointer operation: operator "${operator}" cannot be applied between two pointers`, node);
        }
        // Phase 5.2: one pointer, one non-pointer. Only + and - are valid.
        const pointer = isPointer(left) ? left : (right as CPointerValue);
        const offsetValue = isPointer(left) ? right : left;
        if (isArray(offsetValue)) {
          throw new InterpreterError("Arithmetic between a pointer and an array is not supported", node);
        }
        if (operator === "+") {
          if (!isScalar(offsetValue)) throw new InterpreterError("Pointer arithmetic requires an integer offset", node);
          return pointerArithmetic(pointer, offsetValue.value, scope, node);
        }
        if (operator === "-") {
          if (!isPointer(left)) {
            throw new InterpreterError("Invalid pointer arithmetic: cannot subtract a pointer from an integer", node);
          }
          if (!isScalar(offsetValue)) throw new InterpreterError("Pointer arithmetic requires an integer offset", node);
          return pointerArithmetic(pointer, -offsetValue.value, scope, node);
        }
        // Phase 5.2: any other operator (*, /, %, <<, >>, &, |, ^, etc.) is invalid.
        throw new InterpreterError(`Invalid pointer operation: operator "${operator}" cannot be applied to a pointer`, node);
      }

      return applyBinaryOp(operator, left as CScalarValue, right as CScalarValue);
    }

    case "unary_expression": {
      const operator = node.childForFieldName("operator")?.text ?? "";
      const argumentNode = node.childForFieldName("argument")!;
      const argument = yield* evaluate(argumentNode, scope, functions, callStack);
      if (isPointer(argument)) {
        if (operator === "!") return cBool(!isTruthy(argument));
        // Phase 5.2: clear diagnostic instead of generic "unsupported"
        throw new InterpreterError(`Invalid pointer operation: unary "${operator}" cannot be applied to a pointer`, node);
      }
      if (isArray(argument)) {
        unsupported(node, `"${operator}" is not supported on an array`);
      }
      return applyUnaryOp(operator, argument);
    }

    case "pointer_expression": {
      const operator = node.childForFieldName("operator")?.text;
      const argumentNode = node.childForFieldName("argument")!;

      if (operator === "&") {
        if (argumentNode.type === "identifier") {
          const address = scope.lookupAddress(argumentNode.text);
          if (!address) throw new InterpreterError(`Use of undeclared variable "${argumentNode.text}"`, argumentNode);
          const existing = scope.lookup(argumentNode.text)!;
          if (scope.isStructVarName(argumentNode.text) && isPointer(existing)) {
            return existing;
          }
          if (existing.kind === "array") {
            const dims = existing.dimensions ?? [existing.length];
            return pointerValue(existing.elementType, address, [1, ...dims]);
          }
          const pointeeType: CType | CPointerType | CStructPointee = existing.kind === "pointer" ? existing.pointerType : existing.type;
          return pointerValue(pointeeType, address);
        }

        if (argumentNode.type === "subscript_expression") {
          const arrayNode = argumentNode.childForFieldName("argument");
          const indexNode = argumentNode.childForFieldName("index");
          if (!arrayNode || !indexNode) unsupported(argumentNode, "invalid subscript expression in address-of");

          const arrayVal = yield* evaluate(arrayNode, scope, functions, callStack);
          const indexVal = yield* evaluate(indexNode, scope, functions, callStack);

          if (!isPointer(arrayVal)) {
            throw new InterpreterError("Address-of subscript operator requires a pointer or array", arrayNode);
          }
          if (!isScalar(indexVal)) {
            throw new InterpreterError("Array index must be an integer", indexNode);
          }

          return pointerArithmetic(arrayVal, indexVal.value, scope, node);
        }

        if (argumentNode.type === "field_expression") {
          const { address: fieldAddr, field } = yield* resolveFieldInfo(argumentNode, scope, functions, callStack);
          const pointeeType: CType | CPointerType | CStructPointee = field.type;
          return pointerValue(pointeeType, fieldAddr);
        }

        unsupported(node, "Unsupported address-of expression: the address-of operator (&) is only supported on a variable, array element, or struct field");
      }

      if (operator === "*") {
        const pointer = yield* evaluate(argumentNode, scope, functions, callStack);
        if (!isPointer(pointer)) throw new InterpreterError("Cannot dereference a non-pointer value", node);
        return dereference(pointer, scope, node);
      }

      unsupported(node, `pointer operator "${operator ?? "?"}" is not supported`);
      break;
    }

    case "update_expression": {
      const operator = node.childForFieldName("operator")?.text ?? "++";
      const argumentNode = node.childForFieldName("argument")!;
      const isPrefix = node.child(0)?.text === operator || node.child(0)?.type === operator;

      const lvalue = yield* resolveLValue(argumentNode, scope, functions, callStack);
      const current = lvalue.currentValue;

      let updated: CValue;
      if (isPointer(current)) {
        updated = pointerArithmetic(current, operator === "++" ? 1 : -1, scope, node);
      } else if (isScalar(current)) {
        const delta = operator === "++" ? 1 : -1;
        updated = scalar(current.type, current.value + delta);
      } else {
        unsupported(node, "++/-- is not supported on arrays");
      }

      scope.memory.write(lvalue.address, updated);
      if (lvalue.varName && updated.kind === "pointer") {
        scope.memory.recordPointerAssign(lvalue.varName, updated.target);
      }

      return isPrefix ? updated : current;
    }

    case "assignment_expression": {
      const operator = node.childForFieldName("operator")?.text ?? "=";
      const leftNode = node.childForFieldName("left")!;
      const rightNode = node.childForFieldName("right")!;
      const targetLeftNode = unwrapParens(leftNode);

      // *ptr = value  (or *ptr += value, etc.) — write through a pointer.
      if (targetLeftNode.type === "pointer_expression" && targetLeftNode.childForFieldName("operator")?.text === "*") {
        const pointerArgNode = targetLeftNode.childForFieldName("argument")!;
        const pointer = yield* evaluate(pointerArgNode, scope, functions, callStack);
        if (!isPointer(pointer)) throw new InterpreterError("Cannot dereference a non-pointer value", targetLeftNode);
        if (pointer.target === null) throw new InterpreterError("Null pointer dereference", targetLeftNode);
        assertDereferenceInBounds(pointer.target, scope, targetLeftNode);
        const right = yield* evaluate(rightNode, scope, functions, callStack);
        if (
          operator === "=" &&
          typeof pointer.pointerType.pointee !== "string" &&
          pointer.pointerType.pointee.kind === "struct"
        ) {
          return assignStructValue(pointer.pointerType.pointee.name, pointer.target, right, scope, node);
        }
        const newValue =
          operator === "="
            ? right
            : applyBinaryOp(operator.slice(0, -1), scope.memory.read(pointer.target) as CScalarValue, right as CScalarValue);
        scope.memory.write(pointer.target, newValue);
        return newValue;
      }

      // Phase 6: subscript assignment — arr[i] = value
      if (targetLeftNode.type === "subscript_expression") {
        const arrNode = targetLeftNode.childForFieldName("argument");
        const idxNode = targetLeftNode.childForFieldName("index");
        if (!arrNode || !idxNode) unsupported(targetLeftNode, "invalid subscript expression");
        const arrVal = yield* evaluate(arrNode, scope, functions, callStack);
        const idxVal = yield* evaluate(idxNode, scope, functions, callStack);
        if (!isPointer(arrVal)) throw new InterpreterError("Subscript requires a pointer or array", arrNode);
        if (!isScalar(idxVal)) throw new InterpreterError("Array index must be an integer", idxNode);
        if (arrVal.dimensions && arrVal.dimensions.length > 0) {
          const maxDim = arrVal.dimensions[0];
          if (idxVal.value < 0 || idxVal.value >= maxDim) {
            throw new InterpreterError(
              `Array index ${idxVal.value} is outside the bounds [0, ${maxDim - 1}]`,
              idxNode,
            );
          }
        }
        const target = pointerArithmetic(arrVal, idxVal.value, scope, node);
        if (target.target === null) throw new InterpreterError("Null pointer dereference in subscript assignment", node);
        assertDereferenceInBounds(target.target, scope, node);
        const right = yield* evaluate(rightNode, scope, functions, callStack);
        if (
          operator === "=" &&
          typeof target.pointerType.pointee !== "string" &&
          target.pointerType.pointee.kind === "struct"
        ) {
          return assignStructValue(target.pointerType.pointee.name, target.target, right, scope, node);
        }
        const existingAtTarget = scope.memory.read(target.target);
        const newValue =
          operator === "="
            ? isPointer(existingAtTarget) && isPointer(right)
              ? pointerValue(existingAtTarget.pointerType.pointee, right.target)
              : right
            : applyBinaryOp(operator.slice(0, -1), existingAtTarget as CScalarValue, right as CScalarValue);
        scope.memory.write(target.target, newValue);
        return newValue;
      }

      // Phase 6.2: field_expression assignment — `n.data = 42` or `head->data = 10`
      if (targetLeftNode.type === "field_expression") {
        const { address: fieldAddr, field } = yield* resolveFieldInfo(targetLeftNode, scope, functions, callStack);
        if (field.arraySize !== undefined) {
          throw new InterpreterError(`Cannot assign directly to array field "${field.name}"`, targetLeftNode);
        }
        const right = yield* evaluate(rightNode, scope, functions, callStack);
        if (operator === "=" && typeof field.type !== "string" && field.type.kind === "struct") {
          return assignStructValue(field.type.name, fieldAddr, right, scope, node);
        }
        const existingVal = scope.memory.read(fieldAddr);
        let newValue: CValue;
        if (operator === "=") {
          if (isPointer(existingVal) && isPointer(right)) {
            newValue = pointerValue(existingVal.pointerType.pointee, right.target);
          } else {
            newValue = right;
          }
        } else {
          newValue = applyBinaryOp(operator.slice(0, -1), existingVal as CScalarValue, right as CScalarValue);
        }
        scope.memory.write(fieldAddr, newValue);
        return newValue;
      }

      if (targetLeftNode.type !== "identifier") {
        unsupported(targetLeftNode, "only assignment to simple variables, *pointer, arr[i], or struct fields is supported");
      }
      const right = yield* evaluate(rightNode, scope, functions, callStack);
      const current = scope.lookup(targetLeftNode.text);
      if (
        operator === "=" &&
        scope.isStructVarName(targetLeftNode.text) &&
        current &&
        isPointer(current) &&
        typeof current.pointerType.pointee !== "string" &&
        current.pointerType.pointee.kind === "struct" &&
        current.target !== null
      ) {
        return assignStructValue(current.pointerType.pointee.name, current.target, right, scope, node);
      }
      let newValue: CValue;
      if (operator === "=") {
        if (current && isPointer(current) && isPointer(right)) {
          newValue = pointerValue(current.pointerType.pointee, right.target, right.dimensions ?? current.dimensions);
        } else {
          newValue = right;
        }
      } else if (current && isPointer(current)) {
        // Phase 5.2: pointer compound assignment — only += and -= are valid.
        if (operator === "+=" || operator === "-=") {
          if (isPointer(right)) throw new InterpreterError(`Cannot use "${operator}" with two pointers`, node);
          if (!isScalar(right)) throw new InterpreterError(`Cannot use "${operator}" with a non-scalar value`, node);
          if (!Number.isInteger(right.value)) throw new InterpreterError("Pointer arithmetic requires an integer offset", node);
          const offset = operator === "+=" ? right.value : -right.value;
          newValue = pointerArithmetic(current, offset, scope, node);
        } else {
          throw new InterpreterError(`Invalid pointer assignment: operator "${operator}" cannot be applied to a pointer`, node);
        }
      } else {
        newValue = applyBinaryOp(operator.slice(0, -1), current as CScalarValue, right as CScalarValue);
      }
      scope.assign(targetLeftNode.text, newValue);
      if (newValue.kind === "pointer") scope.memory.recordPointerAssign(targetLeftNode.text, newValue.target);
      return newValue;
    }

    case "cast_expression": {
      const typeNode = node.childForFieldName("type");
      const valueNode = node.childForFieldName("value");
      const value = yield* evaluate(valueNode ?? namedChildren(node)[1]!, scope, functions, callStack);
      if (typeNode && isPointer(value)) {
        const structName = sizeofStructName(typeNode);
        if (structName) {
          return pointerValue({ kind: "struct", name: structName }, value.target);
        }
      }
      return value;
    }

    case "call_expression": {
      const functionNode = node.childForFieldName("function")!;
      const name = functionNode.text;
      const argsNode = node.childForFieldName("arguments");
      const argNodes = argsNode ? namedChildren(argsNode) : [];

      if (name === "printf") return yield* callPrintf(node, argNodes, scope, functions, callStack);
      if (name === "puts") return yield* callPuts(node, argNodes, scope, callStack);
      if (name === "putchar") return yield* callPutchar(node, argNodes, scope, functions, callStack);
      if (name === "scanf") return yield* callScanf(node, argNodes, scope, callStack);
      if (name === "getchar") return yield* callGetchar(node, scope, callStack);
      if (name === "malloc") return yield* callMalloc(node, argNodes, scope, functions, callStack);
      if (name === "calloc") return yield* callCalloc(node, argNodes, scope, functions, callStack);
      if (name === "realloc") return yield* callRealloc(node, argNodes, scope, functions, callStack);
      if (name === "free") return yield* callFree(node, argNodes, scope, functions, callStack);

      const fn = functions.get(name);
      if (!fn) {
        if (isKnownLibraryFunction(name)) {
          unsupported(node, `calls to library functions like "${name}" aren't supported yet — Codevi covers user-defined functions, core control flow, basic stdio, and malloc/calloc/realloc/free only`);
        }
        throw new InterpreterError(`Undefined function: no function named "${name}" is defined`, node);
      }
      const args: CValue[] = [];
      for (const argNode of argNodes) {
        args.push(yield* evaluate(argNode, scope, functions, callStack));
      }
      const result = yield* callFunction(fn, args, functions, callStack, scope.memory, globalStructDefs, currentGlobalScope);
      return result ?? scalar("int", 0);
    }

    // Phase 6: subscript expression — arr[i] is sugar for *(arr + i)
    case "subscript_expression": {
      const arrayNode = node.childForFieldName("argument");
      const indexNode = node.childForFieldName("index");
      if (!arrayNode || !indexNode) unsupported(node, "invalid subscript expression");
      const arrayVal = yield* evaluate(arrayNode, scope, functions, callStack);
      const indexVal = yield* evaluate(indexNode, scope, functions, callStack);
      if (!isPointer(arrayVal)) {
        throw new InterpreterError("Subscript operator requires a pointer or array", arrayNode);
      }
      if (!isScalar(indexVal)) {
        throw new InterpreterError("Array index must be an integer", indexNode);
      }
      if (arrayVal.dimensions && arrayVal.dimensions.length > 0) {
        const maxDim = arrayVal.dimensions[0];
        if (indexVal.value < 0 || indexVal.value >= maxDim) {
          throw new InterpreterError(
            `Array index ${indexVal.value} is outside the bounds [0, ${maxDim - 1}]`,
            indexNode,
          );
        }
      }
      const target = pointerArithmetic(arrayVal, indexVal.value, scope, node);
      return dereference(target, scope, node);
    }

    // Phase 6.2: field_expression — `n.data` or `head->data`
    case "field_expression": {
      const { address: fieldAddr, field } = yield* resolveFieldInfo(node, scope, functions, callStack);
      if (field.arraySize !== undefined) {
        return pointerValue(field.type as CType, fieldAddr, field.dimensions ?? [field.arraySize]);
      }
      if (typeof field.type !== "string" && field.type.kind === "struct") {
        return pointerValue(field.type, fieldAddr);
      }
      return scope.memory.read(fieldAddr);
    }

    case "string_literal":
      unsupported(node, "strings aren't supported as general values yet — Codevi doesn't model character arrays (string literals do work as direct arguments to printf/puts)");

    default:
      unsupported(node);
  }
}

// ---------------------------------------------------------------------------
// Phase 6.2: struct field access resolution
// ---------------------------------------------------------------------------

interface ResolvedFieldInfo {
  address: Address;
  field: StructFieldDefinition;
}

/** Resolves a `field_expression` AST node (`.` or `->` access) to the
 * field info and memory Address of the target field. Used by evaluate (reads),
 * assignment_expression (writes), and resolveLValue. */
function* resolveFieldInfo(
  node: SyntaxNode,
  scope: Scope,
  functions: Map<string, SyntaxNode>,
  callStack: RuntimeFrame[],
): Step<ResolvedFieldInfo> {
  const argumentNode = node.childForFieldName("argument")!;
  const fieldNode = node.childForFieldName("field")!;
  const fieldName = fieldNode.text;

  // Determine if it's `.` or `->` from the AST operator child (not source text substring search)
  const opNode = node.children.find((c) => c !== null && (c.text === "." || c.text === "->"));
  const isArrow = opNode?.text === "->";

  const baseValue = yield* evaluate(argumentNode, scope, functions, callStack);

  if (!isPointer(baseValue)) {
    throw new InterpreterError(
      `Field access requires a struct pointer (got ${baseValue.kind})`,
      node,
    );
  }

  let baseAddress: Address;
  if (isArrow) {
    // `ptr->field` — dereference the pointer first
    if (baseValue.target === null) {
      throw new InterpreterError("Null pointer dereference in field access (->)", node);
    }
    assertDereferenceInBounds(baseValue.target, scope, node);
    baseAddress = { space: baseValue.target.space, id: baseValue.target.id, slot: baseValue.target.slot };
  } else {
    // `var.field` — the variable itself is a pointer to the struct storage
    if (baseValue.target === null) {
      throw new InterpreterError("Invalid struct access (null)", node);
    }
    assertDereferenceInBounds(baseValue.target, scope, node);
    baseAddress = { space: baseValue.target.space, id: baseValue.target.id, slot: baseValue.target.slot };
  }

  // Look up the struct definition to find the field's slot offset
  const pointee = baseValue.pointerType.pointee;
  if (typeof pointee === "string" || pointee.kind !== "struct") {
    throw new InterpreterError(
      `Field access operator requires a struct pointer, not ${formatPointerType(baseValue.pointerType)}`,
      node,
    );
  }
  const structDef = scope.lookupStruct(pointee.name);
  if (!structDef) {
    throw new InterpreterError(`Unknown struct type "struct ${pointee.name}"`, node);
  }
  const field = structDef.fields.find((f) => f.name === fieldName);
  if (!field) {
    throw new InterpreterError(
      `struct ${pointee.name} has no field named "${fieldName}"`,
      node,
    );
  }

  return {
    address: { space: baseAddress.space, id: baseAddress.id, slot: baseAddress.slot + field.slotOffset },
    field,
  };
}

/** Resolves a `field_expression` AST node (`.` or `->` access) to the
 * memory Address of the target field. Used by both evaluate (reads)
 * and assignment_expression (writes). */
export function* resolveFieldAddress(
  node: SyntaxNode,
  scope: Scope,
  functions: Map<string, SyntaxNode>,
  callStack: RuntimeFrame[],
): Step<Address> {
  const { address } = yield* resolveFieldInfo(node, scope, functions, callStack);
  return address;
}

interface ResolvedLValue {
  address: Address;
  currentValue: CValue;
  varName?: string;
}

/** Resolves an assignable lvalue node to its memory Address and currentValue.
 * Used by update_expression (++ and --). */
function* resolveLValue(
  node: SyntaxNode,
  scope: Scope,
  functions: Map<string, SyntaxNode>,
  callStack: RuntimeFrame[],
): Step<ResolvedLValue> {
  const unwrapped = unwrapParens(node);

  if (unwrapped.type === "identifier") {
    if (scope.isArrayName(unwrapped.text)) {
      unsupported(unwrapped, "++/-- is not supported on arrays");
    }
    const address = scope.lookupAddress(unwrapped.text);
    if (!address) {
      throw new InterpreterError(`Undeclared identifier "${unwrapped.text}"`, unwrapped);
    }
    const currentValue = scope.memory.read(address);
    return { address, currentValue, varName: unwrapped.text };
  }

  if (unwrapped.type === "pointer_expression" && unwrapped.childForFieldName("operator")?.text === "*") {
    const pointerArgNode = unwrapped.childForFieldName("argument")!;
    const pointer = yield* evaluate(pointerArgNode, scope, functions, callStack);
    if (!isPointer(pointer)) throw new InterpreterError("Cannot dereference a non-pointer value", unwrapped);
    if (pointer.target === null) throw new InterpreterError("Null pointer dereference", unwrapped);
    if (pointer.target.space === "heap" && !scope.memory.isActiveHeapBlock(pointer.target)) {
      throw new InterpreterError(`Use after free: ${formatAddress(pointer.target)} was already freed`, unwrapped);
    }
    const currentValue = scope.memory.read(pointer.target);
    return { address: pointer.target, currentValue };
  }

  if (unwrapped.type === "subscript_expression") {
    const arrNode = unwrapped.childForFieldName("argument");
    const idxNode = unwrapped.childForFieldName("index");
    if (!arrNode || !idxNode) unsupported(unwrapped, "invalid subscript expression");
    const arrVal = yield* evaluate(arrNode, scope, functions, callStack);
    const idxVal = yield* evaluate(idxNode, scope, functions, callStack);
    if (!isPointer(arrVal)) throw new InterpreterError("Subscript requires a pointer or array", arrNode);
    if (!isScalar(idxVal)) throw new InterpreterError("Array index must be an integer", idxNode);
    if (arrVal.dimensions && arrVal.dimensions.length > 0) {
      const maxDim = arrVal.dimensions[0];
      if (idxVal.value < 0 || idxVal.value >= maxDim) {
        throw new InterpreterError(
          `Array index ${idxVal.value} is outside the bounds [0, ${maxDim - 1}]`,
          idxNode,
        );
      }
    }
    const target = pointerArithmetic(arrVal, idxVal.value, scope, unwrapped);
    if (target.target === null) throw new InterpreterError("Null pointer dereference in subscript", unwrapped);
    const currentValue = scope.memory.read(target.target);
    return { address: target.target, currentValue };
  }

  if (unwrapped.type === "field_expression") {
    const { address: fieldAddr, field } = yield* resolveFieldInfo(unwrapped, scope, functions, callStack);
    if (field.arraySize !== undefined) {
      unsupported(unwrapped, "++/-- is not supported on arrays");
    }
    const currentValue = scope.memory.read(fieldAddr);
    return { address: fieldAddr, currentValue };
  }

  throw new InterpreterError(`Expression is not assignable (lvalue required for ++/--): "${unwrapped.text}"`, unwrapped);
}
