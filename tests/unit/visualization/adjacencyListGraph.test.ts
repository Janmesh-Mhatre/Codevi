import { describe, it, expect } from "vitest";
import { detectGraphModels } from "../../../src/visualization/detectors/graphDetector";
import { extractStructureGraph } from "../../../src/visualization/detectors/structureDetector";
import { layoutGraphStructures } from "../../../src/visualization/layout/graphLayout";
import { graphModelToStructureItem } from "../../../src/visualization/models/graphTypes";
import type {
  ExecutionStep,
  ExecutionValue,
  HeapBlock,
  StackFrame,
} from "../../../src/execution/models/executionTypes";

function makeStep(overrides: Partial<ExecutionStep> = {}): ExecutionStep {
  const defaultFrame: StackFrame = {
    functionName: "main",
    callDepth: 1,
    line: 1,
    parameters: {},
    locals: {},
    addresses: {},
    isActive: true,
  };

  return {
    line: 1,
    column: 0,
    endLine: 1,
    endColumn: 10,
    astNodeType: "expression_statement",
    functionName: "main",
    callDepth: 1,
    description: "test step",
    variables: {},
    callStack: [defaultFrame],
    heap: [],
    pointerView: { relationships: [], stackVariables: [], heapBlocks: [] },
    stepAccesses: [],
    ...overrides,
  };
}

function makeHeapNode(
  id: number,
  targetVertex: number,
  nextBlockId: number | null,
  nextFirst = false,
): HeapBlock {
  const targetVal: ExecutionValue = { kind: "scalar", type: "int", value: targetVertex };
  const nextVal: ExecutionValue = {
    kind: "pointer",
    type: "struct Node*",
    target: nextBlockId !== null ? { space: "heap", id: nextBlockId, slot: 0 } : null,
  };
  return {
    address: { space: "heap", id, slot: 0 },
    byteSize: 16,
    active: true,
    values: nextFirst ? [nextVal, targetVal] : [targetVal, nextVal],
  };
}

function makePtrArray(
  headIds: (number | null)[],
  typeName = "struct Node*[]",
): ExecutionValue & { kind: "array" } {
  return {
    kind: "array",
    type: typeName,
    address: { space: "stack", id: 0, slot: 0 },
    length: headIds.length,
    dimensions: [headIds.length],
    values: headIds.map((id) => ({
      kind: "pointer",
      type: "struct Node*",
      target: id !== null ? { space: "heap", id, slot: 0 } : null,
    })),
  };
}

describe("Phase 6.5.4: Adjacency List Graphs V1", () => {
  it("1. detects basic adjacency list with one neighbor per vertex", () => {
    const step = makeStep({
      callStack: [
        {
          functionName: "main",
          callDepth: 1,
          line: 10,
          parameters: {},
          locals: {
            graph: makePtrArray([1, 2, null]),
          },
          addresses: {},
          isActive: true,
        },
      ],
      heap: [makeHeapNode(1, 1, null), makeHeapNode(2, 2, null)],
    });

    const models = detectGraphModels(step);
    expect(models).toHaveLength(1);
    expect(models[0].representation).toBe("adjacency-list");
    expect(models[0].nodes).toHaveLength(3);
    expect(models[0].edges).toHaveLength(2);
    expect(models[0].edges[0].source).toBe("graph_v_0");
    expect(models[0].edges[0].target).toBe("graph_v_1");
    expect(models[0].edges[1].source).toBe("graph_v_1");
    expect(models[0].edges[1].target).toBe("graph_v_2");
  });

  it("2. detects multiple neighbors per vertex, shared destinations, and multiple incoming edges", () => {
    // 0 -> 1 -> 2, 1 -> 2, 2 -> NULL
    const step = makeStep({
      callStack: [
        {
          functionName: "main",
          callDepth: 1,
          line: 10,
          parameters: {},
          locals: {
            adj: makePtrArray([10, 12, null]),
          },
          addresses: {},
          isActive: true,
        },
      ],
      heap: [
        makeHeapNode(10, 1, 11),
        makeHeapNode(11, 2, null),
        makeHeapNode(12, 2, null),
      ],
    });

    const models = detectGraphModels(step);
    expect(models).toHaveLength(1);
    expect(models[0].nodes).toHaveLength(3);
    expect(models[0].edges).toHaveLength(3);
    const targetsFrom0 = models[0].edges
      .filter((e) => e.source === "adj_v_0")
      .map((e) => e.target);
    expect(targetsFrom0).toEqual(["adj_v_1", "adj_v_2"]);
    const incomingTo2 = models[0].edges.filter((e) => e.target === "adj_v_2");
    expect(incomingTo2).toHaveLength(2);
  });

  it("3. detects directed cycles and self-loops", () => {
    // 0 -> 1, 1 -> 0, 2 -> 2 (self-loop)
    const step = makeStep({
      callStack: [
        {
          functionName: "main",
          callDepth: 1,
          line: 10,
          parameters: {},
          locals: {
            graph: makePtrArray([1, 2, 3]),
          },
          addresses: {},
          isActive: true,
        },
      ],
      heap: [
        makeHeapNode(1, 1, null),
        makeHeapNode(2, 0, null),
        makeHeapNode(3, 2, null),
      ],
    });

    const models = detectGraphModels(step);
    expect(models).toHaveLength(1);
    expect(models[0].metadata?.hasSelfLoops).toBe(true);
    expect(models[0].metadata?.hasCycles).toBe(true);
  });

  it("4. handles disconnected vertices, disconnected components, and empty/NULL lists", () => {
    // 0 -> 1, 2 -> 3, 4 -> NULL
    const step = makeStep({
      callStack: [
        {
          functionName: "main",
          callDepth: 1,
          line: 10,
          parameters: {},
          locals: {
            adjList: makePtrArray([1, null, 2, null, null]),
          },
          addresses: {},
          isActive: true,
        },
      ],
      heap: [makeHeapNode(1, 1, null), makeHeapNode(2, 3, null)],
    });

    const models = detectGraphModels(step);
    expect(models).toHaveLength(1);
    expect(models[0].nodes).toHaveLength(5);
    expect(models[0].edges).toHaveLength(2);
    expect(models[0].metadata?.hasCycles).toBe(false);
  });

  it("5. supports multiple adjacency-list graph variables in the same step", () => {
    const step = makeStep({
      callStack: [
        {
          functionName: "main",
          callDepth: 1,
          line: 10,
          parameters: {},
          locals: {
            g1: makePtrArray([1, null]),
            g2: makePtrArray([2, null, null]),
          },
          addresses: {},
          isActive: true,
        },
      ],
      heap: [makeHeapNode(1, 1, null), makeHeapNode(2, 2, null)],
    });

    const models = detectGraphModels(step);
    expect(models).toHaveLength(2);
    expect(models[0].id).toBe("adjlist:g1");
    expect(models[1].id).toBe("adjlist:g2");
    expect(models[0].nodes[0].id).toBe("g1_v_0");
    expect(models[1].nodes[0].id).toBe("g2_v_0");
  });

  it("6. supports struct-array adjacency list (struct Vertex graph[N])", () => {
    const structArray: ExecutionValue = {
      kind: "array",
      type: "struct Vertex[3]",
      address: { space: "stack", id: 0, slot: 0 },
      length: 3,
      dimensions: [3],
      values: [
        {
          kind: "pointer",
          type: "struct Vertex",
          target: null,
          structValues: [
            { kind: "scalar", type: "int", value: 0 },
            { kind: "pointer", type: "struct Edge*", target: { space: "heap", id: 1, slot: 0 } },
          ],
        },
        {
          kind: "pointer",
          type: "struct Vertex",
          target: null,
          structValues: [
            { kind: "scalar", type: "int", value: 1 },
            { kind: "pointer", type: "struct Edge*", target: null },
          ],
        },
        {
          kind: "pointer",
          type: "struct Vertex",
          target: null,
          structValues: [
            { kind: "scalar", type: "int", value: 2 },
            { kind: "pointer", type: "struct Edge*", target: { space: "heap", id: 2, slot: 0 } },
          ],
        },
      ],
    };

    const step = makeStep({
      callStack: [
        {
          functionName: "main",
          callDepth: 1,
          line: 10,
          parameters: {},
          locals: { graph: structArray },
          addresses: {},
          isActive: true,
        },
      ],
      heap: [makeHeapNode(1, 1, null), makeHeapNode(2, 0, null)],
    });

    const models = detectGraphModels(step);
    expect(models).toHaveLength(1);
    expect(models[0].representation).toBe("adjacency-list");
    expect(models[0].edges).toHaveLength(2);
    expect(models[0].edges[0]).toMatchObject({ source: "graph_v_0", target: "graph_v_1" });
    expect(models[0].edges[1]).toMatchObject({ source: "graph_v_2", target: "graph_v_0" });
  });

  it("7. supports dynamically allocated adjacency list (struct Node **graph = malloc(...))", () => {
    const step = makeStep({
      callStack: [
        {
          functionName: "main",
          callDepth: 1,
          line: 10,
          parameters: {},
          locals: {
            graph: {
              kind: "pointer",
              type: "struct Node**",
              target: { space: "heap", id: 100, slot: 0 },
            },
          },
          addresses: {},
          isActive: true,
        },
      ],
      heap: [
        {
          address: { space: "heap", id: 100, slot: 0 },
          byteSize: 24,
          active: true,
          values: [
            { kind: "pointer", type: "struct Node*", target: { space: "heap", id: 1, slot: 0 } },
            { kind: "pointer", type: "struct Node*", target: null },
            { kind: "pointer", type: "struct Node*", target: { space: "heap", id: 2, slot: 0 } },
          ],
        },
        makeHeapNode(1, 2, null, true), // nextFirst = true
        makeHeapNode(2, 1, null, true),
      ],
    });

    const models = detectGraphModels(step);
    expect(models).toHaveLength(1);
    expect(models[0].nodes).toHaveLength(3);
    expect(models[0].edges).toHaveLength(2);
    expect(models[0].edges[0]).toMatchObject({ source: "graph_v_0", target: "graph_v_2" });
    expect(models[0].edges[1]).toMatchObject({ source: "graph_v_2", target: "graph_v_1" });
  });

  it("8. prevents false positives on ordinary linked lists and ambiguous pointer arrays", () => {
    const step = makeStep({
      callStack: [
        {
          functionName: "main",
          callDepth: 1,
          line: 10,
          parameters: {},
          locals: {
            // Ordinary linked list (single pointer, not an array)
            head: {
              kind: "pointer",
              type: "struct Node*",
              target: { space: "heap", id: 1, slot: 0 },
            },
            // Ambiguous array named 'list' with no valid graph edges
            list: makePtrArray([null, null, null]),
            // Unrelated pointer array
            items: makePtrArray([1, 2]),
          },
          addresses: {},
          isActive: true,
        },
      ],
      heap: [makeHeapNode(1, 10, 2), makeHeapNode(2, 20, null)],
    });

    const models = detectGraphModels(step);
    const adjListModels = models.filter((m) => m.representation === "adjacency-list");
    expect(adjListModels).toHaveLength(0);
  });

  it("9. integrates with graphModelToStructureItem, extractStructureGraph, and layoutGraphStructures", () => {
    const step = makeStep({
      callStack: [
        {
          functionName: "main",
          callDepth: 1,
          line: 10,
          parameters: {},
          locals: {
            graph: makePtrArray([1, 2, null]),
          },
          addresses: {},
          isActive: true,
        },
      ],
      heap: [makeHeapNode(1, 1, null), makeHeapNode(2, 2, null)],
    });

    const models = detectGraphModels(step);
    const item = graphModelToStructureItem(models[0]);
    expect(item.kind).toBe("graph");
    expect(item.nodes).toHaveLength(3);
    expect(item.links).toHaveLength(2);

    const layout = layoutGraphStructures(item.nodes, item.links, 24, 24);
    expect(layout.placedNodes).toHaveLength(3);
    expect(layout.placedLinks).toHaveLength(2);

    const sg = extractStructureGraph(step);
    const graphStruct = sg.structures.find((s) => s.id === "graph:adjlist:graph");
    expect(graphStruct).toBeDefined();
  });
});
