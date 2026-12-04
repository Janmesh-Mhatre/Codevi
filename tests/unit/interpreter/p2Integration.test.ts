import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupParsedTrees, parseC, runCollectingSteps, getParser } from "../helpers/interpreterTestHelpers";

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

describe("Codevi P2: Full Integration & Regression", () => {
  it("9.1-9.4: combines typedef, const pointers, void* casts, unions, and function pointers", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      #include <stdlib.h>

      typedef struct { int id; int marks; } Student;
      typedef Student *StudentPtr;
      typedef union { int number; float decimal; } Data;
      typedef int (*Operation)(int, int);

      int add(int a, int b) { return a + b; }

      int main() {
        Student s = { 101, 95 };
        const Student *cptr = &s;

        void *memory = malloc(sizeof(Student));
        StudentPtr dyn = (Student *)memory;
        dyn->id = 202;
        dyn->marks = 88;

        Data d;
        d.number = 100;

        Operation op = add;
        int sum = op(cptr->marks, dyn->marks);

        printf("%d,%d,%d,%d", cptr->marks, dyn->id, d.number, sum);
        free(memory);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("95,202,100,183");
  });

  it("9.5-9.6: full combined program with memcpy, memmove, unions, const, void*, typedef, and function pointers", async () => {
    const code = `
      #include <stdio.h>
      #include <stdlib.h>
      #include <string.h>

      typedef union {
        int iVal;
        char cVal;
      } Payload;

      typedef struct {
        int id;
        Payload payload;
      } Record;

      typedef int (*Scorer)(const Record *);

      int scoreInt(const Record *r) {
        return r->id * 10 + r->payload.iVal;
      }

      int scoreChar(const Record *r) {
        return r->id * 10 + r->payload.cVal;
      }

      int main() {
        Record *records = malloc(3 * sizeof(Record));
        records[0].id = 1; records[0].payload.iVal = 5;
        records[1].id = 2; records[1].payload.cVal = 'A';

        // Copy records[0] into records[2] via void* and memcpy
        void *dst = &records[2];
        const Record *src = &records[0];
        memcpy(dst, src, sizeof(Record));

        // Shift [0..1] -> [1..2] with memmove
        memmove(&records[1], &records[0], 2 * sizeof(Record));

        Scorer scorers[2] = { scoreInt, scoreChar };
        int total = scorers[0](&records[1]) + scorers[1](&records[2]);
        printf("%d,%c,%d", records[1].id, records[2].payload.cVal, total);

        free(records);
        return 0;
      }
    `;
    const { outcome, output } = await runCode(code);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("1,A,100");

    // Verify step-by-step execution via ExecutionEngine
    const parser = await getParser();
    mockTree = parser.parse(code)!;
    const engine = new ExecutionEngine();
    for (let i = 0; i < 300; i++) {
      engine.step();
      const st = engine.getState();
      if (st.status === "completed" || st.status === "error") break;
    }
    expect(engine.getState().status).toBe("completed");
    expect(engine.getState().output).toBe("1,A,100");
  });
});
