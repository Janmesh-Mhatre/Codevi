import { interpretProgram } from "../../interpreter/interpreter";
import { formatFunctionPointerType, formatPointerType, type CValue } from "../../interpreter/values";
import { formatAddress, type Address } from "../../memory/memory";
import type { InputRequest, InputResumeValue, InterpreterStep, StackFrameSnapshot } from "../../interpreter/types";
import type { MemoryModel } from "../../memory/memory";
import { parseScanfValue, describeScanfSpecifier } from "../../stdlib/stdio";
import { getCurrentTree, getLastDiagnostics } from "../../parser/parserService";
import { orderHeapBlocks } from "../../visualization/connectors/connectorRouting";
import { scope } from "../../utils/logger";
import {
  INITIAL_EXECUTION_STATE,
  type ExecutionLogEntry,
  type ExecutionState,
  type ExecutionStep,
  type ExecutionValue,
  type HeapBlock,
  type PointerRelationship,
  type PointerViewData,
  type PointerViewVariable,
  type StackFrame,
  type StepMemoryAccess,
} from "../models/executionTypes";

const log = scope("executionEngine");

/** Hard ceiling on total steps in a single run — what actually stops
 * `while (1) {}` rather than letting it run forever. Generous for any
 * realistic (if inefficient) student loop, small enough to resolve in
 * well under a second of wall-clock time. See
 * docs/PHASE_3_EXECUTION.md → "Runaway execution". Output events count
 * toward this too (Phase 4.1) — see "Output vs input events" in
 * docs/PHASE_4_1_STDIO.md. */
const MAX_EXECUTION_STEPS = 200_000;

/** How long a single synchronous burst of stepping is allowed to run
 * before yielding back to the browser via setTimeout — keeps a Run in
 * progress from ever blocking a frame, independent of the step count
 * above (that one's about eventual termination, this one's about
 * responsiveness). */
const TIME_BUDGET_MS = 12;

const MAX_LOG_ENTRIES = 50;

let logIdCounter = 0;

function toPlainValue(value: CValue, memory?: MemoryModel, includeStructValues = true): ExecutionValue {
  if (value.kind === "pointer") {
    let structValues: ExecutionValue[] | undefined;
    if (
      includeStructValues &&
      memory &&
      value.target &&
      value.target.space === "stack" &&
      typeof value.pointerType.pointee !== "string" &&
      "kind" in value.pointerType.pointee &&
      value.pointerType.pointee.kind === "struct"
    ) {
      const arr = memory.getStackArray(value.target);
      if (arr) {
        const slotVals = memory.stackArraySlotValues(value.target);
        structValues = slotVals.map((v) => toPlainValue(v, memory, false));
      }
    }
    const baseTypeStr = formatPointerType(value.pointerType.pointee);
    const pointerTypeStr =
      value.dimensions && value.dimensions.length > 1
        ? `${baseTypeStr.replace(/\s*\*$/, "")} (*)${value.dimensions.slice(1).map((d) => `[${d}]`).join("")}`
        : baseTypeStr;
    return {
      kind: "pointer",
      type: pointerTypeStr,
      target: value.target,
      ...(structValues ? { structValues } : {}),
    };
  }
  if (value.kind === "function-pointer") {
    return {
      kind: "function-pointer",
      type: formatFunctionPointerType(value.pointerType.signature),
      functionName: value.functionName,
    };
  }
  if (value.kind === "array") {
    const slotValues = memory ? memory.stackArraySlotValues(value.baseAddress) : [];
    const elemTypeStr =
      typeof value.elementType === "string"
        ? value.elementType
        : value.elementType.kind === "struct"
          ? `struct ${value.elementType.name}`
          : value.elementType.kind === "function-pointer"
            ? formatFunctionPointerType(value.elementType.signature)
            : formatPointerType(value.elementType.pointee);
    const typeStr =
      value.dimensions && value.dimensions.length > 1
        ? `${elemTypeStr}${value.dimensions.map((d) => `[${d}]`).join("")}`
        : `${elemTypeStr}[${value.length}]`;
    return {
      kind: "array",
      type: typeStr,
      address: value.baseAddress,
      length: value.length,
      values: slotValues.map((v) => toPlainValue(v, memory, false)),
      dimensions: value.dimensions,
    };
  }
  return { kind: "scalar", type: value.type, value: value.value };
}

function toPlainValues(values: Record<string, CValue>, memory?: MemoryModel): Record<string, ExecutionValue> {
  const result: Record<string, ExecutionValue> = {};
  for (const [name, value] of Object.entries(values)) {
    result[name] = toPlainValue(value, memory);
  }
  return result;
}

function toStackFrame(frame: StackFrameSnapshot, isActive: boolean, memory: MemoryModel): StackFrame {
  return {
    functionName: frame.functionName,
    callDepth: frame.callDepth,
    line: frame.line,
    parameters: toPlainValues(frame.parameters, memory),
    locals: toPlainValues(frame.locals, memory),
    addresses: frame.addresses,
    isActive,
    structVarNames: frame.structVarNames,
  };
}

/** Every heap allocation made so far this run, active or freed — freed
 * blocks are kept (not dropped) so the Memory/Visualization tab can show
 * a block as freed rather than have it silently vanish. See
 * docs/PHASE_5_POINTERS.md → "Heap visualization". */
function toHeapBlocks(memory: MemoryModel): HeapBlock[] {
  return memory.allAllocations().map((allocation) => ({
    address: allocation.address,
    slotCount: allocation.slotCount,
    byteSize: allocation.byteSize,
    active: allocation.active,
    origin: allocation.origin,
    values: memory.slotValues(allocation.address).map((v) => toPlainValue(v, memory)),
  }));
}

/** Phase 6: computes all pointer relationships for the Pointer View tab.
 * Scans every variable across all frames, identifies pointers, resolves
 * their targets to variable names where possible, and checks validity. */
function computePointerViewData(
  callStack: StackFrame[],
  heap: HeapBlock[],
  memory: MemoryModel,
  globals?: Record<string, ExecutionValue>,
  globalAddresses?: Record<string, Address>,
): PointerViewData {
  // Build a map: address-key → variable name for target resolution
  const addressToName = new Map<string, string>();
  const allVars: PointerViewVariable[] = [];

  if (globals && globalAddresses) {
    for (const [name, value] of Object.entries(globals)) {
      const addr = globalAddresses[name];
      if (addr) {
        const addrKey = `${addr.space}:${addr.id}:${addr.slot}`;
        addressToName.set(addrKey, name);

        let displayValue = value;
        if (value.kind === "array" && value.values.length === 0) {
          const arrValues = memory.stackArraySlotValues(value.address);
          displayValue = { ...value, values: arrValues.map((v) => toPlainValue(v, memory)) };
        }

        allVars.push({
          name,
          address: addr,
          value: displayValue,
          isArray: value.kind === "array",
          arrayLength: value.kind === "array" ? value.length : undefined,
        });
      }
    }
  }

  for (const frame of callStack) {
    const vars = { ...frame.parameters, ...frame.locals };
    for (const [name, value] of Object.entries(vars)) {
      const addr = frame.addresses[name];
      if (addr) {
        const canonicalAddr =
          frame.structVarNames?.includes(name) && value.kind === "pointer" && value.target
            ? value.target
            : addr;
        const addrKey = `${canonicalAddr.space}:${canonicalAddr.id}:${canonicalAddr.slot}`;
        addressToName.set(addrKey, name);

        // Fill array values from memory for display if not already populated
        let displayValue = value;
        if (value.kind === "array" && value.values.length === 0) {
          const arrValues = memory.stackArraySlotValues(value.address);
          displayValue = { ...value, values: arrValues.map((v) => toPlainValue(v, memory)) };
        }

        allVars.push({
          name,
          address: addr,
          value: displayValue,
          isArray: value.kind === "array",
          arrayLength: value.kind === "array" ? value.length : undefined,
        });
      }
    }
  }

  // Also map heap base addresses to allow resolution
  for (const block of heap) {
    const addrKey = `${block.address.space}:${block.address.id}:${block.address.slot}`;
    if (!addressToName.has(addrKey)) {
      addressToName.set(addrKey, formatAddress(block.address));
    }
  }

  // Build relationships
  const relationships: PointerRelationship[] = [];
  const varSources: Array<{ vars: Record<string, ExecutionValue>; addresses: Record<string, Address> }> = [];
  if (globals && globalAddresses) {
    varSources.push({ vars: globals, addresses: globalAddresses });
  }
  for (const frame of callStack) {
    varSources.push({ vars: { ...frame.parameters, ...frame.locals }, addresses: frame.addresses });
  }

  for (const source of varSources) {
    const vars = source.vars;
    for (const [name, value] of Object.entries(vars)) {
      if (value.kind !== "pointer") continue;

      const pointerAddr = source.addresses[name];
      const targetAddr = value.target;

      if (targetAddr === null) {
        relationships.push({
          pointerName: name,
          pointerAddress: pointerAddr,
          targetAddress: null,
          targetName: null,
          targetRegion: "none",
          status: "null",
          chainDepth: 0,
        });
        continue;
      }

      // Resolve target name
      const targetKey = `${targetAddr.space}:${targetAddr.id}:${targetAddr.slot}`;
      // For arrays, the base address (slot 0) has the name
      const baseKey = `${targetAddr.space}:${targetAddr.id}:0`;
      let targetName = addressToName.get(targetKey) ?? addressToName.get(baseKey) ?? null;

      // If pointing to a stack array element, format as arr[slot]
      if (targetAddr.space === "stack" && addressToName.has(baseKey)) {
        const stackArr = memory.getStackArray(targetAddr);
        if (stackArr) {
          const baseName = addressToName.get(baseKey)!;
          targetName = `${baseName}[${targetAddr.slot}]`;
        }
      } else if (targetAddr.slot > 0 && addressToName.has(baseKey)) {
        const baseName = addressToName.get(baseKey)!;
        targetName = `${baseName}[${targetAddr.slot}]`;
      }

      // Determine status
      let status: PointerRelationship["status"] = "valid";
      if (targetAddr.space === "heap") {
        const block = heap.find((b) => b.address.id === targetAddr.id);
        if (!block) {
          status = "invalid";
        } else if (!block.active) {
          status = "freed";
        }
      }

      relationships.push({
        pointerName: name,
        pointerAddress: pointerAddr,
        targetAddress: targetAddr,
        targetName,
        targetRegion: targetAddr.space,
        status,
        chainDepth: 0,
      });
    }
  }

  // Phase 6.2: Scan active heap blocks for pointer fields (e.g. `next` pointer in linked list nodes)
  for (const block of heap) {
    if (!block.active) continue;
    for (let slot = 0; slot < block.values.length; slot++) {
      const val = block.values[slot];
      if (val.kind !== "pointer") continue;

      const pointerAddr: Address = { space: "heap", id: block.address.id, slot };
      const targetAddr = val.target;
      const cell = memory.getCell(pointerAddr);
      const fieldName = cell?.label && !cell.label.startsWith("heap block")
        ? cell.label
        : (slot === 1 ? "next" : slot === 2 ? "prev" : `field${slot}`);
      const pointerName = `${formatAddress(block.address)}->${fieldName}`;

      if (targetAddr === null) {
        relationships.push({
          pointerName,
          pointerAddress: pointerAddr,
          targetAddress: null,
          targetName: null,
          targetRegion: "none",
          status: "null",
          chainDepth: 1,
          fieldName,
        });
        continue;
      }

      const targetKey = `${targetAddr.space}:${targetAddr.id}:${targetAddr.slot}`;
      const baseKey = `${targetAddr.space}:${targetAddr.id}:0`;
      let targetName = addressToName.get(targetKey) ?? addressToName.get(baseKey) ?? null;

      let status: PointerRelationship["status"] = "valid";
      if (targetAddr.space === "heap") {
        const targetBlock = heap.find((b) => b.address.id === targetAddr.id);
        if (!targetBlock) {
          status = "invalid";
        } else if (!targetBlock.active) {
          status = "freed";
        }
      }

      relationships.push({
        pointerName,
        pointerAddress: pointerAddr,
        targetAddress: targetAddr,
        targetName,
        targetRegion: targetAddr.space,
        status,
        chainDepth: 1,
        fieldName,
      });
    }
  }

  // Deduplicate identical relationships (same source + field + destination)
  const uniqueRelationships: PointerRelationship[] = [];
  const seenRelKeys = new Set<string>();
  for (const rel of relationships) {
    const srcKey = rel.pointerAddress ? formatAddress(rel.pointerAddress) : rel.pointerName;
    const fldKey = rel.fieldName ?? rel.pointerName;
    const tgtKey = rel.targetAddress ? formatAddress(rel.targetAddress) : "null";
    const key = `${srcKey}::${fldKey}::${tgtKey}`;
    if (seenRelKeys.has(key)) continue;
    seenRelKeys.add(key);
    uniqueRelationships.push(rel);
  }

  // Compute chain depths for pointer-to-pointer visualization
  const nameToRelation = new Map(uniqueRelationships.map((r) => [r.pointerName, r]));
  for (const rel of uniqueRelationships) {
    if (rel.targetName && nameToRelation.has(rel.targetName)) {
      const inner = nameToRelation.get(rel.targetName)!;
      inner.chainDepth = Math.max(inner.chainDepth, rel.chainDepth + 1);
    }
  }

  const orderedHeap = orderHeapBlocks(heap, uniqueRelationships, allVars);

  return { relationships: uniqueRelationships, stackVariables: allVars, heapBlocks: orderedHeap };
}

export function toExecutionStep(step: InterpreterStep): ExecutionStep {
  const callStack = step.callStack.map((frame, index) => toStackFrame(frame, index === step.callStack.length - 1, step.memory));
  const heap = toHeapBlocks(step.memory);
  /** Phase 6.1: resolve raw MemoryEvents into StepMemoryAccess by
   * looking up each address in the memory model for variable name
   * and slot index. Only read/write events are forwarded — dereference
   * events are internal bookkeeping not shown in the visualization. */
  const stepAccesses: StepMemoryAccess[] = step.stepAccesses
    .filter((e) => e.kind === "read" || e.kind === "write")
    .map((e) => {
      const cell = step.memory.getCell(e.address);
      const access: StepMemoryAccess = {
        kind: e.kind as "read" | "write",
        address: e.address,
      };
      if (cell) {
        access.variableName = cell.label;
        access.slotIndex = e.address.slot;
      }
      return access;
    });
  const initializedSlots: Record<string, boolean[]> = {};
  const recordInitForAddr = (addr: Address | undefined) => {
    if (!addr || addr.space !== "stack") return;
    const arr = step.memory.getStackArray(addr);
    if (!arr) return;
    const key = formatAddress(arr.baseAddress);
    if (initializedSlots[key]) return;
    const flags: boolean[] = [];
    for (let i = 0; i < arr.slotCount; i++) {
      flags.push(step.memory.isInitialized({ space: "stack", id: arr.baseAddress.id, slot: i }));
    }
    initializedSlots[key] = flags;
  };
  for (const frame of step.callStack) {
    for (const addr of Object.values(frame.addresses)) {
      recordInitForAddr(addr);
    }
    for (const val of [...Object.values(frame.parameters), ...Object.values(frame.locals)]) {
      if (val.kind === "pointer" && val.target) recordInitForAddr(val.target);
      else if (val.kind === "array") recordInitForAddr(val.baseAddress);
    }
  }
  if (step.globalAddresses) {
    for (const addr of Object.values(step.globalAddresses)) {
      recordInitForAddr(addr);
    }
  }
  if (step.globals) {
    for (const val of Object.values(step.globals)) {
      if (val.kind === "pointer" && val.target) recordInitForAddr(val.target);
      else if (val.kind === "array") recordInitForAddr(val.baseAddress);
    }
  }

  return {
    line: step.node.startPosition.row,
    column: step.node.startPosition.column,
    endLine: step.node.endPosition.row,
    endColumn: step.node.endPosition.column,
    astNodeType: step.node.type,
    functionName: step.functionName,
    callDepth: step.callDepth,
    description: step.description,
    variables: toPlainValues(step.variables, step.memory),
    callStack,
    heap,
    globals: step.globals ? toPlainValues(step.globals, step.memory) : undefined,
    globalAddresses: step.globalAddresses,
    structDefs: step.structDefs,
    globalStructVarNames: step.globalStructVarNames,
    initializedSlots,
    activeUnionMembers: step.activeUnionMembers,
    pointerView: computePointerViewData(
      callStack,
      heap,
      step.memory,
      step.globals ? toPlainValues(step.globals, step.memory) : undefined,
      step.globalAddresses,
    ),
    stepAccesses,
  };
}

type Listener = (state: ExecutionState) => void;
type AdvanceOutcome = "stepped" | "finished" | "waiting";

/**
 * Owns the interpreter's lifecycle: Idle -> Preparing -> Running/Paused/
 * WaitingForInput -> Completed/Error, plus Run/Pause/Step/Reset and
 * (Phase 4.1) provideInput/cancelInput. Framework-independent by design
 * (see docs/PHASE_3_EXECUTION.md → "Clean layering") — its only
 * dependencies are parserService and the pure stdio parsing helpers,
 * never React or Zustand. executionStore.ts is what bridges this to
 * Zustand.
 */
export class ExecutionEngine {
  private state: ExecutionState = INITIAL_EXECUTION_STATE;
  private generator: Generator<InterpreterStep, CValue | undefined, InputResumeValue | undefined> | null = null;
  private readonly listeners = new Set<Listener>();
  /** Bumped on every reset/fresh prepare so a setTimeout-chained run
   * loop from a previous run can recognize it's stale and stop, even
   * though it can't be cancelled directly once scheduled. */
  private runToken = 0;
  private pendingRequest: InputRequest | null = null;
  /** Whether a free-running Run (not a manual Step) was in progress when
   * an input request interrupted it — so providing input can correctly
   * resume running rather than dropping back to merely Paused. */
  private resumeRunningAfterInput = false;

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState(): ExecutionState {
    return this.state;
  }

  private setState(patch: Partial<ExecutionState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  private appendLog(message: string, level: ExecutionLogEntry["level"]): void {
    const entry: ExecutionLogEntry = { id: `log-${++logIdCounter}`, message, level };
    const nextLog = [...this.state.log, entry].slice(-MAX_LOG_ENTRIES);
    this.setState({ log: nextLog });
  }

  /** Run: starts fresh from Idle/Completed/Error, or resumes a free-run
   * from Paused. No-op while already Running/Preparing/WaitingForInput —
   * you can't skip past a pending input request by clicking Run. */
  run(): void {
    if (this.state.status === "running" || this.state.status === "preparing" || this.state.status === "waiting-for-input") return;
    if (this.state.status !== "paused" && !this.prepare()) return;

    this.appendLog(this.state.stepCount > 0 ? "Execution resumed" : "Execution started", "info");
    this.setState({ status: "running" });
    this.runToken++;
    this.scheduleChunk(this.runToken);
  }

  pause(): void {
    if (this.state.status !== "running") return;
    this.setState({ status: "paused" });
    const line = this.state.currentStep ? `, line ${this.state.currentStep.line + 1}` : "";
    this.appendLog(`Execution paused${line}`, "info");
  }

  /** Step Forward: from Idle/Completed/Error this starts execution and
   * takes exactly one step (landing Paused); from Paused it takes one
   * more step. No-op while Running/Preparing/WaitingForInput — Step
   * Forward cannot skip a pending input request. */
  step(): void {
    if (this.state.status === "running" || this.state.status === "preparing" || this.state.status === "waiting-for-input") return;
    if (this.state.status !== "paused" && !this.prepare()) return;
    this.advanceOne();
  }

  /**
   * Resolves a pending input request (Phase 4.1). Validates `raw`
   * against the pending request's specifier before ever touching the
   * generator — an invalid value never reaches the interpreter, it just
   * sets `inputError` and stays in "waiting-for-input" for another
   * attempt. See docs/PHASE_4_1_STDIO.md → "Validation happens before
   * resuming, not inside the interpreter".
   */
  provideInput(raw: string): void {
    if (this.state.status !== "waiting-for-input" || !this.pendingRequest) return;
    const parsed = parseScanfValue(raw, this.pendingRequest.specifier);
    if (!parsed) {
      this.setState({ inputError: `"${raw}" isn't ${describeScanfSpecifier(this.pendingRequest.specifier)} — try again.` });
      return;
    }
    const resumeRunning = this.resumeRunningAfterInput;
    this.pendingRequest = null;
    this.resumeRunningAfterInput = false;
    this.setState({ status: resumeRunning ? "running" : "paused", pendingInput: null, inputError: null });
    const outcome = this.advanceOne({ cancelled: false, value: parsed });
    if (resumeRunning && outcome === "stepped") {
      this.runToken++;
      this.scheduleChunk(this.runToken);
    }
  }

  /** Cancels a pending input request — resumes the generator with a
   * cancellation signal, which the interpreter turns into a normal
   * InterpreterError ("Input was cancelled"), reusing the same
   * error-handling path as any other execution error rather than
   * needing its own. */
  cancelInput(): void {
    if (this.state.status !== "waiting-for-input") return;
    this.pendingRequest = null;
    this.resumeRunningAfterInput = false;
    this.setState({ pendingInput: null, inputError: null });
    this.advanceOne({ cancelled: true });
  }

  reset(): void {
    this.runToken++;
    this.generator = null;
    this.pendingRequest = null;
    this.resumeRunningAfterInput = false;
    this.state = INITIAL_EXECUTION_STATE;
    for (const listener of this.listeners) listener(this.state);
  }

  /** Validates there's something runnable and constructs the
   * interpreter generator. Returns false (and sets an Error state)
   * if source has syntax errors or no `main`, matching "Invalid C
   * source" / "Parser errors" from the error-handling requirements. */
  private prepare(): boolean {
    this.setState({ status: "preparing" });

    const diagnostics = getLastDiagnostics();
    if (diagnostics.length > 0) {
      this.fail("Cannot run: fix the syntax errors shown in the editor first");
      return false;
    }

    const rootNode = getCurrentTree()?.rootNode;
    if (!rootNode) {
      this.fail("Cannot run: no parsed source is available yet");
      return false;
    }

    try {
      this.generator = interpretProgram(rootNode);
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return false;
    }

    this.setState({
      status: "paused",
      stepCount: 0,
      currentStep: null,
      returnValue: null,
      errorMessage: null,
      output: "",
      pendingInput: null,
      inputError: null,
    });
    return true;
  }

  /**
   * Advances the generator by one *user-visible* unit of work. Output
   * events (printf/puts/putchar) are drained and appended automatically
   * without stopping — from the outside, "one step" still means "one
   * statement", matching Phase 3's contract; producing output along the
   * way is a side effect of that step, not a separate pausable moment.
   * An input-request, by contrast, always stops here and returns
   * "waiting" — that one genuinely can't be skipped past.
   */
  private advanceOne(resume?: InputResumeValue): AdvanceOutcome {
    if (!this.generator) {
      this.fail("Execution engine has no program prepared");
      return "finished";
    }
    try {
      let next = this.generator.next(resume);
      while (!next.done && next.value.kind === "output") {
        this.setState({ output: this.state.output + (next.value.output ?? ""), stepCount: this.state.stepCount + 1 });
        next = this.generator.next();
      }

      if (next.done) {
        this.finish(next.value);
        return "finished";
      }

      const step = next.value;
      if (step.kind === "input-request" && step.inputRequest) {
        this.pendingRequest = step.inputRequest;
        this.resumeRunningAfterInput = this.state.status === "running";
        this.setState({
          status: "waiting-for-input",
          currentStep: toExecutionStep(step),
          stepCount: this.state.stepCount + 1,
          pendingInput: { specifier: step.inputRequest.specifier, source: step.inputRequest.source },
        });
        this.appendLog(`Waiting for input — ${step.inputRequest.source}`, "info");
        return "waiting";
      }

      this.setState({ currentStep: toExecutionStep(step), stepCount: this.state.stepCount + 1 });
      if (this.state.status !== "running") {
        this.setState({ status: "paused" });
      }
      return "stepped";
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return "finished";
    }
  }

  private finish(result: CValue | undefined): void {
    const returnValue = result ? toPlainValue(result) : null;
    this.setState({ status: "completed", returnValue });
    const description = returnValue
      ? returnValue.kind === "pointer"
        ? `${returnValue.type} (${returnValue.target ? formatAddress(returnValue.target) : "NULL"})`
        : returnValue.kind === "function-pointer"
          ? `${returnValue.type} (${returnValue.functionName ?? "NULL"})`
          : returnValue.kind === "array"
            ? `${returnValue.type}`
            : String(returnValue.value)
      : null;
    this.appendLog(description ? `Execution completed — returned ${description}` : "Execution completed", "info");
  }

  private fail(message: string): void {
    log.error(message);
    this.setState({ status: "error", errorMessage: message });
    this.appendLog(message, "error");
  }

  /** Runs steps synchronously for up to TIME_BUDGET_MS, then yields back
   * to the browser via setTimeout(0) and reschedules itself — the
   * "don't block the main thread" requirement — until the program
   * finishes, errors, needs input, hits the step limit, or is
   * paused/reset out from under it (checked via runToken). */
  private scheduleChunk(token: number): void {
    setTimeout(() => {
      if (token !== this.runToken || this.state.status !== "running") return;

      const chunkStart = performance.now();
      while (performance.now() - chunkStart < TIME_BUDGET_MS) {
        if (this.state.stepCount >= MAX_EXECUTION_STEPS) {
          this.fail(`Execution stopped: exceeded ${MAX_EXECUTION_STEPS.toLocaleString()} steps — likely an infinite loop`);
          return;
        }
        const outcome = this.advanceOne();
        if (outcome === "finished" || outcome === "waiting") return;
        if (token !== this.runToken || this.state.status !== "running") return;
      }
      this.scheduleChunk(token);
    }, 0);
  }
}
