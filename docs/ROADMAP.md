# Codevi Roadmap

## Development Strategy

- Build phase by phase.
- Each phase must be stable and verified before continuing.
- Do not recreate the project; extend existing systems.
- Work on the existing repository only.
- Browser-first development.
- Codevi is a pure browser-based React + TypeScript web application (no native desktop runtime or Tauri wrapper).

## Phases & Progress

0.  [x] **Architecture & Planning** — Blueprint, phase strategy, governance.
1.  [x] **Project Foundation** — React 19, TypeScript, Tailwind CSS v4, Monaco Editor, workbench layout.
2.  [x] **Parser Integration** — Tree-sitter WASM (`web-tree-sitter` + `tree-sitter-c`), AST Viewer, syntax diagnostics.
3.  [x] **Execution Engine** — Generator-based C interpreter, Run / Pause / Step Forward / Reset controls, user-defined functions, recursion, switch/case/break/continue.
4.  [x] **Memory, Variables & Stack Visualization** — Call stack frames, active scope inspection, execution change highlighting.
    - [x] **Phase 4.1 Basic C stdio** — `printf`, `scanf` (interactive pause), `puts`, `putchar`, `getchar`.
5.  [x] **Pointers & Dynamic Memory** — `&`, `*`, `**`, `malloc`/`calloc`/`realloc`/`free`, simulated address space (`S001`, `H001`), safety errors (double-free, use-after-free).
6.  [x] **Pointer Visualization & Comprehensive Memory Model**
    - [x] **P1: Advanced Structure & Array Integration** — Struct copying, `int (*ptr)[N]`, struct pointer arithmetic with one-past pointer formation, dynamic struct arrays, dynamic pointer arrays, struct value/pointer args & returns.
    - [x] **P2: Advanced C Language Support** — `typedef` aliases, `const`-qualified pointers/structs, `void *` & explicit casts, `union` shared storage & active member tracking, `memcpy`/`memmove`, and function pointers.
    - [x] **Phase 6.0 Core Pointer View** — Interactive SVG graph, outward stack-to-stack connector loops, `%p` location vs target address distinction, pointer arithmetic/subtraction, 9-theme design system.
    - [x] **Phase 6.1 Array Visualization** — 1D and 2D stack arrays, active index tracking (`i ▾`), boundary cues, per-step read/write access highlighting.
    - [x] **Phase 6.2 Linked List Support** — Struct definitions, field access (`.`, `->`), heap-to-heap SVG connectors, linked-list traversal ordering, circular list cycle detection.
    - [x] **Phase 6.3 Stack & Queue Visualization** — Array-backed Stack (`top` indicator) and Queue (`front`/`rear` indicators) visualization in `VariableArrayViewPanel`.
    - [x] **Phase 6.4 Binary Tree & BST Visualization** — Binary tree detection (`left`, `right`), BST invariant validation, metrics calculation, and Reingold-Tilford hierarchical layout.
    - [x] **Phase 6.5 Graph Foundation** — Unified `GraphModel` architecture and layered layout engine.
        - [x] **Phase 6.5.1 Graph Foundation V1** — Unified model, layered layout, component separation, back-edge routing.
        - [x] **Phase 6.5.2 Pointer-Based Graphs** — Discovers multi-target nodes, shared destinations ($in\text{-}degree \ge 2$), directed cycles, and self-loops from pointer heap blocks.
        - [x] **Phase 6.5.3 Adjacency Matrix Graphs** — $N \times N$ 2D square array detection, replacement with interactive graph, 3-color DFS cycle detection, and targeted obstacle-avoidance clearance routing.
7.  [ ] **Advanced Data Structures & Extended Representations**
    - [x] Singly Linked Lists (completed in Phase 6.2)
    - [x] Circular Linked Lists (completed in Phase 6.2)
    - [x] Array-Backed Stacks & Queues (completed in Phase 6.3)
    - [x] Binary Search Trees (completed in Phase 6.4)
    - [x] Pointer-Based Graphs (completed in Phase 6.5.2)
    - [x] Adjacency Matrix Graphs (completed in Phase 6.5.3)
    - [ ] Graph Adjacency Lists (planned)
    - [ ] Doubly Linked Lists (in progress)
8.  [ ] **Algorithm Visualization** (Sorting, searching, step-by-step partition/merge)
9.  [ ] **Explanation Engine** (Dynamic step explanations, complexity hints)
10. [ ] **Debugging Tools** (Breakpoints, watch expressions, Step Back / reverse execution)
11. [ ] **AI Integration** (Optional assistance layer)
12. [ ] **Multi-language Support**
13. [ ] **Optimization & Final Desktop Release**
