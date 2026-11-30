import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupParsedTrees, parseC, runCollectingSteps, getParser } from "../helpers/interpreterTestHelpers";
import { extractStructureGraph } from "../../../src/visualization/detectors/structureDetector";

let mockTree: import("web-tree-sitter").Tree | null = null;
vi.mock("../../../src/parser/parserService", () => ({
  getCurrentTree: () => mockTree,
  getLastDiagnostics: () => [],
}));

const { ExecutionEngine } = await import("../../../src/execution/engine/ExecutionEngine");

afterEach(() => {
  mockTree = null;
  cleanupParsedTrees();
});

async function runCode(code: string) {
  const root = await parseC(code);
  expect(root.hasError).toBe(false);
  const outcome = runCollectingSteps(root);
  const output = outcome.history
    .filter((s) => s.kind === "output")
    .map((s) => s.output)
    .join("");
  return { outcome, output };
}

describe("Codevi P0: Core Structure and Structure-Pointer Support", () => {
  it("P0.1: positional, designated, nested, and zero-initialized struct aggregates", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      struct Address { int pin; int code; };
      struct Node { int data; struct Node *next; };
      struct Person { int age; struct Address address; };
      int main() {
        struct Node a = {10, NULL};
        struct Node b = {20, &a};
        struct Node c = {30};
        struct Node d = { .next = &b, .data = 40 };
        struct Person p = { .age = 25, .address = {.pin = 401303} };
        printf("%d,%d,%d,%d,%d,%d,%d\\n",
          a.data, a.next == NULL, b.next->data, c.next == NULL, d.data, p.address.pin, p.address.code);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("10,1,10,1,40,401303,0\n");
  });

  it("P0.1: rejects invalid field designator and duplicate designators", async () => {
    const invalidField = await runCode(`
      struct Node { int data; };
      int main() { struct Node a = { .missing = 10 }; return 0; }
    `);
    expect(invalidField.outcome.error?.message).toMatch(/no field named "missing"/);

    const dupField = await runCode(`
      struct Node { int data; };
      int main() { struct Node a = { .data = 1, .data = 2 }; return 0; }
    `);
    expect(dupField.outcome.error?.message).toMatch(/Duplicate designator/);
  });

  it("P0.2: (*ptr).field read/write equivalence with ptr->field", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      struct Node { int data; };
      int main() {
        struct Node n = {10};
        struct Node *ptr = &n;
        printf("%d,", (*ptr).data);
        (*ptr).data = 100;
        printf("%d,%d\\n", ptr->data, n.data);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("10,100,100\n");
  });

  it("P0.3: arrays of structures with independent elements, loops, and nested structs", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      struct Inner { int v; };
      struct Node { int data; struct Inner inner; };
      int main() {
        struct Node arr[3];
        for (int i = 0; i < 3; i++) {
          arr[i].data = (i + 1) * 10;
          arr[i].inner.v = i + 1;
        }
        arr[1].data = 99;
        printf("%d,%d,%d,%d\\n", arr[0].data, arr[1].data, arr[2].data, arr[2].inner.v);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("10,99,30,3\n");
  });

  it("P0.4: arrays of structure pointers, NULL entries, and (*arr[i]).member", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      struct Node { int data; };
      int main() {
        struct Node a = {10};
        struct Node b = {20};
        struct Node *arr[3];
        arr[0] = &a;
        arr[1] = &b;
        arr[2] = NULL;
        (*arr[0]).data = 15;
        printf("%d,%d,%d\\n", arr[0]->data, (*arr[1]).data, arr[2] == NULL);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("15,20,1\n");
  });

  it("P0.4: diagnoses dereferencing NULL entry in pointer array", async () => {
    const { outcome } = await runCode(`
      struct Node { int data; };
      int main() {
        struct Node *arr[2] = {NULL, NULL};
        int x = arr[0]->data;
        return x;
      }
    `);
    expect(outcome.error?.message).toMatch(/Null pointer dereference/);
  });

  it("P0.5: structure pointer-to-pointer (**p) reads, writes, and reassignment", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      struct Node { int data; };
      int main() {
        struct Node n1 = {10};
        struct Node n2 = {20};
        struct Node *ptr = &n1;
        struct Node **p = &ptr;
        printf("%d,", (*p)->data);
        (*p)->data = 50;
        *p = &n2;
        printf("%d,%d\\n", n1.data, (*p)->data);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("10,50,20\n");
  });

  it("P0.6: nested structure member access via . and ->", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      struct Address { int pin; };
      struct Person { int age; struct Address address; };
      int main() {
        struct Person p = { .age = 25, .address = {.pin = 401303} };
        struct Person *ptr = &p;
        printf("%d,", p.address.pin);
        ptr->address.pin = 500001;
        printf("%d\\n", p.address.pin);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("401303,500001\n");
  });

  it("P0.7: structure assignment (shallow copy, independent storage) and incompatible struct rejection", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      struct Node { int data; int value; struct Node *next; };
      int main() {
        struct Node target = {99, 0, NULL};
        struct Node a = {10, 20, &target};
        struct Node b;
        b = a;
        b.data = 100;
        printf("%d,%d,%d\\n", a.data, b.data, b.next->data);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("10,100,99\n");

    const incompat = await runCode(`
      struct A { int x; };
      struct B { int x; };
      int main() {
        struct A a = {1};
        struct B b = {2};
        a = b;
        return 0;
      }
    `);
    expect(incompat.outcome.error?.message).toMatch(/Incompatible struct assignment/);
  });

  it("P0.8 & P0.9: structure pointers passed to and returned from functions", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      struct Node { int data; };
      void update(struct Node *ptr) { ptr->data = 100; }
      struct Node *getNode(struct Node *ptr) { return ptr; }
      struct Node *getNull() { return NULL; }
      int main() {
        struct Node n = {10};
        update(&n);
        struct Node *p = getNode(&n);
        struct Node *q = getNull();
        printf("%d,%d,%d\\n", n.data, p->data, q == NULL);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("100,100,1\n");
  });

  it("Integration Stress Test (Section 15) + Visualization verification", async () => {
    const code = `
      #include <stdio.h>

      struct Node {
          int data;
          struct Node *next;
      };

      struct Node *getNode(struct Node **arr, int index) {
          return arr[index];
      }

      void updateNode(struct Node *ptr, int value) {
          (*ptr).data = value;
      }

      int main() {
          struct Node a = {10, NULL};
          struct Node b = {.data = 20, .next = &a};
          struct Node c = {30, &b};

          struct Node *nodes[3];

          nodes[0] = &a;
          nodes[1] = &b;
          nodes[2] = &c;

          struct Node **p = nodes;

          printf("%d\\n", (*p)->data);

          p++;

          updateNode(*p, 200);

          printf("%d\\n", nodes[1]->data);

          struct Node copy = b;

          copy.data = 500;

          printf("%d\\n", b.data);
          printf("%d\\n", copy.data);

          struct Node *result = getNode(nodes, 2);

          printf("%d\\n", result->data);

          return 0;
      }
    `;

    const { outcome, output } = await runCode(code);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("10\n200\n200\n500\n30\n");

    // Verify ExecutionEngine + StructureGraph visualization state before main returns
    const parser = await getParser();
    mockTree = parser.parse(code);
    const engine = new ExecutionEngine();
    const steps: import("../../../src/execution/models/executionTypes").ExecutionStep[] = [];
    for (let i = 0; i < 200; i++) {
      engine.step();
      const st = engine.getState();
      if (st.currentStep) steps.push(st.currentStep);
      if (st.status === "completed" || st.status === "error") break;
    }
    const finalState = engine.getState();
    expect(finalState.status).toBe("completed");
    expect(steps.length).toBeGreaterThan(0);

    // Find the step right after `result = getNode(nodes, 2)` (near the end of main)
    const stepWithAllVars = [...steps].reverse().find(
      (s) => s.variables["result"] && s.variables["copy"] && s.variables["nodes"],
    );
    expect(stepWithAllVars).toBeDefined();
    expect(stepWithAllVars!.variables["nodes"].kind).toBe("array");

    const sg = extractStructureGraph(stepWithAllVars!);
    expect(sg.structures.length).toBeGreaterThan(0);
    const ptrGraph = sg.structures.find((s) => s.kind === "pointer-graph");
    expect(ptrGraph).toBeDefined();
    expect(ptrGraph!.links.some((l) => l.status === "valid")).toBe(true);

    // Verify struct a has NULL next pointer and nodes array has 3 pointer targets
    const varA = stepWithAllVars!.variables["a"];
    expect(varA.kind).toBe("pointer");
    if (varA.kind === "pointer") {
      expect(varA.structValues?.[1]).toMatchObject({ kind: "pointer", target: null });
    }
    const varNodes = stepWithAllVars!.variables["nodes"];
    expect(varNodes.kind).toBe("array");
    if (varNodes.kind === "array") {
      expect(varNodes.values).toHaveLength(3);
      expect(varNodes.values.every((v) => v.kind === "pointer" && v.target !== null)).toBe(true);
    }
  });
});
