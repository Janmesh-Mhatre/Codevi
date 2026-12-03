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

describe("Codevi P1: Advanced Structure and Array Integration", () => {
  describe("P1.1: Structure Copying", () => {
    it("copies scalar, nested struct, and array members independently", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        struct Date { int day; int month; };
        struct Student { int id; int marks[2]; struct Date dob; };
        int main() {
          struct Student s1 = { 1, { 80, 90 }, { 15, 8 } };
          struct Student s2;
          s2 = s1;
          s2.id = 2;
          s2.marks[0] = 99;
          s2.dob.day = 20;
          printf("%d,%d,%d,%d,%d,%d", s1.id, s1.marks[0], s1.dob.day, s2.id, s2.marks[0], s2.dob.day);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("1,80,15,2,99,20");
    });

    it("performs shallow copy of pointer members on struct assignment", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        struct Holder { int *ptr; };
        int main() {
          int x = 10;
          struct Holder h1 = { &x };
          struct Holder h2 = h1;
          *h2.ptr = 42;
          printf("%d,%d", *h1.ptr, *h2.ptr);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("42,42");
    });

    it("rejects incompatible struct assignment with a clear diagnostic", async () => {
      const { outcome } = await runCode(`
        struct A { int x; };
        struct B { int x; };
        int main() {
          struct A a = {1};
          struct B b = {2};
          a = b;
          return 0;
        }
      `);
      expect(outcome.error).toBeDefined();
      expect(outcome.error?.message).toMatch(/Incompatible struct assignment/);
    });
  });

  describe("P1.2: Pointer-to-Array", () => {
    it("supports int (*ptr)[3] = &arr; with (*ptr)[i] reads and writes", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        int main() {
          int arr[3] = {10, 20, 30};
          int (*ptr)[3] = &arr;
          (*ptr)[1] = 99;
          printf("%d,%d,%d,%d", (*ptr)[0], (*ptr)[1], (*ptr)[2], arr[1]);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("10,99,30,99");
    });

    it("supports pointer-to-array initialization from 2D array with ptr++ and (*ptr)[i]", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        int main() {
          int matrix[2][3] = {
            {10, 20, 30},
            {40, 50, 60}
          };
          int (*ptr)[3] = matrix;
          printf("First row:\\n");
          for (int i = 0; i < 3; i++) {
            printf("%d ", (*ptr)[i]);
          }
          ptr++;
          printf("\\nSecond row:\\n");
          for (int i = 0; i < 3; i++) {
            printf("%d ", (*ptr)[i]);
          }
          printf("\\nSpecific element: %d", (*ptr)[2]);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("First row:\n10 20 30 \nSecond row:\n40 50 60 \nSpecific element: 60");
    });

    it("supports pointer-to-array over 2D array rows with ptr[i][j] and *(ptr + 1)", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        int main() {
          int mat[2][3] = {{1, 2, 3}, {4, 5, 6}};
          int (*ptr)[3] = mat;
          ptr[1][2] = 77;
          printf("%d,%d,%d", (*ptr)[0], (*(ptr + 1))[1], mat[1][2]);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("1,5,77");
    });

    it("preserves distinct types for int * and int (*)[3] in ExecutionEngine", async () => {
      const code = `
        int main() {
          int matrix[2][3] = {{10, 20, 30}, {40, 50, 60}};
          int (*ptr)[3] = matrix;
          int *elemPtr = &matrix[0][0];
          (*ptr)[1] = 25;
          ptr++;
          (*ptr)[2] = 65;
          return 0;
        }
      `;
      const parser = await getParser();
      const tree = parser.parse(code);
      expect(tree).not.toBeNull();
      mockTree = tree!;
      const engine = new ExecutionEngine();
      const steps: import("../../../src/execution/models/executionTypes").ExecutionStep[] = [];
      for (let i = 0; i < 200; i++) {
        engine.step();
        const st = engine.getState();
        if (st.currentStep) steps.push(st.currentStep);
        if (st.status === "completed" || st.status === "error") break;
      }
      expect(engine.getState().status).toBe("completed");
      const withBoth = [...steps].reverse().find((s) => s.variables["ptr"] && s.variables["elemPtr"]);
      expect(withBoth).toBeDefined();
      expect(withBoth!.variables["ptr"].type).toBe("int (*)[3]");
      expect(withBoth!.variables["elemPtr"].type).toBe("int*");
    });

    it("preserves array-of-pointers int *arr[3] distinct from int (*ptr)[3]", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        int main() {
          int a = 5, b = 6, c = 7;
          int *arr[3] = {&a, &b, &c};
          printf("%d,%d,%d", *arr[0], *arr[1], *arr[2]);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("5,6,7");
    });

    it("reports out-of-bounds access through (*ptr)[i]", async () => {
      const { outcome } = await runCode(`
        int main() {
          int arr[3] = {10, 20, 30};
          int (*ptr)[3] = &arr;
          int bad = (*ptr)[3];
          return bad;
        }
      `);
      expect(outcome.error).toBeDefined();
      expect(outcome.error?.message).toMatch(/outside the bounds/i);
    });
  });

  describe("P1.3: Structure Pointer Arithmetic", () => {
    it("supports ptr++, ptr--, ptr + n, ptr - n, ptr += n, ptr -= n, and p2 - p1 on struct arrays", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        struct Student { int id; int marks; };
        int main() {
          struct Student arr[3] = { {1, 80}, {2, 90}, {3, 95} };
          struct Student *p = arr;
          int a = p->id;
          p++;
          int b = p->id;
          p += 1;
          int c = p->marks;
          p -= 2;
          int d = (p + 2)->id;
          struct Student *p2 = &arr[2];
          int diff = p2 - p;
          int cmp = (p < p2) && (p2 > p) && (p != p2);
          p2--;
          int e = p2->id;
          printf("%d,%d,%d,%d,%d,%d,%d", a, b, c, d, diff, cmp, e);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("1,2,95,3,2,1,2");
    });

    it("detects out-of-bounds struct pointer arithmetic", async () => {
      const { outcome } = await runCode(`
        struct Student { int id; int marks; };
        int main() {
          struct Student arr[2] = { {1, 80}, {2, 90} };
          struct Student *p = arr;
          p += 2;
          return p->id;
        }
      `);
      expect(outcome.error).toBeDefined();
      expect(outcome.error?.message).toMatch(/outside the bounds/i);
    });
  });

  describe("P1.4: Dynamic Structure Arrays", () => {
    it("supports malloc(n * sizeof(struct Student)), indexed field access, nested struct fields, and pointer arithmetic", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        #include <stdlib.h>
        struct Date { int day; int month; };
        struct Student { int id; struct Date dob; };
        int main() {
          struct Student *students = malloc(3 * sizeof(struct Student));
          students[0].id = 101;
          students[0].dob.day = 5;
          students[1].id = 102;
          students[1].dob.day = 12;
          (students + 2)->id = 103;
          (students + 2)->dob.month = 9;
          printf("%d,%d,%d,%d,%d,%d",
            students[0].id, students[0].dob.day,
            students[1].id, students[1].dob.day,
            students[2].id, students[2].dob.month);
          free(students);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("101,5,102,12,103,9");
    });

    it("supports calloc and realloc for dynamic struct arrays", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        #include <stdlib.h>
        struct Student { int id; int marks; };
        int main() {
          struct Student *s = calloc(2, sizeof(struct Student));
          s[0].id = 10; s[0].marks = 85;
          s = realloc(s, 3 * sizeof(struct Student));
          s[2].id = 30; s[2].marks = 95;
          printf("%d,%d,%d,%d", s[0].id, s[1].id, s[2].id, s[2].marks);
          free(s);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("10,0,30,95");
    });

    it("supports R3: dynamic allocation of 3 structs, ptr++/--, one-past pointer formation, dereference rejection, beyond-one-past rejection, and free(items)", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        #include <stdlib.h>
        struct Item { int id; int value; };
        int main() {
          struct Item *items = malloc(3 * sizeof(struct Item));
          items[0].id = 1; items[0].value = 100;
          items[1].id = 2; items[1].value = 200;
          items[2].id = 3; items[2].value = 300;
          struct Item *ptr = items;
          int a = ptr->id;
          ptr++;
          int b = ptr->id;
          ptr++;
          int c = ptr->id;
          ptr++;
          int dist = ptr - items;
          ptr--;
          int d = ptr->value;
          printf("%d,%d,%d,%d,%d", a, b, c, dist, d);
          free(items);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("1,2,3,3,300");

      const derefOnePast = await runCode(`
        #include <stdlib.h>
        struct Item { int id; int value; };
        int main() {
          struct Item *items = malloc(3 * sizeof(struct Item));
          struct Item *ptr = items + 3;
          return ptr->id;
        }
      `);
      expect(derefOnePast.outcome.error).toBeDefined();
      expect(derefOnePast.outcome.error?.message).toMatch(/outside the bounds/i);

      const movePastOnePast = await runCode(`
        #include <stdlib.h>
        struct Item { int id; int value; };
        int main() {
          struct Item *items = malloc(3 * sizeof(struct Item));
          struct Item *ptr = items;
          ptr++;
          ptr++;
          ptr++;
          ptr++;
          return 0;
        }
      `);
      expect(movePastOnePast.outcome.error).toBeDefined();
      expect(movePastOnePast.outcome.error?.message).toMatch(/outside the bounds/i);
    });

    it("detects out-of-bounds access and use-after-free on dynamic struct arrays", async () => {
      const oob = await runCode(`
        #include <stdlib.h>
        struct Student { int id; int marks; };
        int main() {
          struct Student *s = malloc(2 * sizeof(struct Student));
          int x = s[2].id;
          return x;
        }
      `);
      expect(oob.outcome.error).toBeDefined();
      expect(oob.outcome.error?.message).toMatch(/outside the bounds/i);

      const uaf = await runCode(`
        #include <stdlib.h>
        struct Student { int id; int marks; };
        int main() {
          struct Student *s = malloc(2 * sizeof(struct Student));
          s[0].id = 1;
          free(s);
          return s[0].id;
        }
      `);
      expect(uaf.outcome.error).toBeDefined();
      expect(uaf.outcome.error?.message).toMatch(/Use after free/i);
    });
  });

  describe("P1.5: Dynamic Pointer Arrays", () => {
    it("supports struct Student **students = malloc(3 * sizeof(struct Student *)) with &s, NULL, ->, and (*students[i]).field", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        #include <stdlib.h>
        struct Student { int id; int marks; };
        int main() {
          struct Student s1 = { 1, 80 };
          struct Student s2 = { 2, 90 };
          struct Student **students = malloc(3 * sizeof(struct Student *));
          students[0] = &s1;
          students[1] = &s2;
          students[2] = NULL;
          students[1]->marks = 95;
          printf("%d,%d,%d,%d", students[0]->id, (*students[1]).marks, students[2] == NULL, s2.marks);
          free(students);
          // Targets s1 and s2 remain valid after freeing the pointer array
          printf(",%d,%d", s1.id, s2.marks);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("1,95,1,95,1,95");
    });

    it("detects NULL pointer dereference inside dynamic pointer array", async () => {
      const { outcome } = await runCode(`
        #include <stdlib.h>
        struct Student { int id; int marks; };
        int main() {
          struct Student **students = malloc(2 * sizeof(struct Student *));
          students[0] = NULL;
          return students[0]->id;
        }
      `);
      expect(outcome.error).toBeDefined();
      expect(outcome.error?.message).toMatch(/Null pointer dereference/i);
    });
  });

  describe("P1.6: Structure Function Arguments and Return Values", () => {
    it("passes struct by value (isolated copy) and by pointer (mutates caller)", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        struct Student { int id; int marks; };
        void tryMutateByVal(struct Student s) {
          s.marks = 0;
        }
        void mutateByPtr(struct Student *s) {
          s->marks = 99;
        }
        int main() {
          struct Student s1 = { 1, 80 };
          tryMutateByVal(s1);
          int afterVal = s1.marks;
          mutateByPtr(&s1);
          printf("%d,%d", afterVal, s1.marks);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("80,99");
    });

    it("returns struct by value into declaration and assignment, and returns heap struct pointer", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        #include <stdlib.h>
        struct Student { int id; int marks; };
        struct Student createStudent(int id, int marks) {
          struct Student s = { id, marks };
          return s;
        }
        struct Student *allocStudent(int id, int marks) {
          struct Student *p = malloc(sizeof(struct Student));
          p->id = id;
          p->marks = marks;
          return p;
        }
        int main() {
          struct Student s1 = createStudent(10, 88);
          struct Student s2;
          s2 = createStudent(20, 92);
          struct Student *hp = allocStudent(30, 97);
          printf("%d,%d,%d,%d,%d,%d", s1.id, s1.marks, s2.id, s2.marks, hp->id, hp->marks);
          free(hp);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("10,88,20,92,30,97");
    });
  });

  describe("P1.7: Explicit Deep-Copy Pattern vs Shallow Copy", () => {
    it("supports explicit deep-copy through malloc and dereferenced pointer copy while keeping s2 = s1 shallow", async () => {
      const { outcome, output } = await runCode(`
        #include <stdio.h>
        #include <stdlib.h>
        struct Record { int id; int *marks; };
        int main() {
          struct Record s1;
          s1.id = 1;
          s1.marks = malloc(sizeof(int));
          *s1.marks = 75;

          // Shallow copy shares pointer
          struct Record shallow = s1;
          *shallow.marks = 80;
          int afterShallow = *s1.marks;

          // Explicit deep copy allocates independent storage
          struct Record s2 = s1;
          s2.marks = malloc(sizeof(int));
          *s2.marks = *s1.marks;
          *s2.marks = 95;

          printf("%d,%d,%d", afterShallow, *s1.marks, *s2.marks);
          free(s1.marks);
          free(s2.marks);
          return 0;
        }
      `);
      expect(outcome.error).toBeUndefined();
      expect(output).toBe("80,80,95");
    });
  });
});
