import { Fragment, useState } from "react";
import { MemoryStick } from "lucide-react";
import { PanelShell } from "../common/PanelShell";
import { useExecutionStore } from "../../state/executionStore";
import { formatExecutionValue } from "../../execution/utils/formatValue";
import { formatAddress, type Address } from "../../memory/memory";
import {
  buildStructMemberEntries,
  extractStructTag,
  getCanonicalStructAddress,
  isStructArrayType,
} from "./structPanelHelpers";

/**
 * Live as of Phase 4, extended in Phase 5 with real (simulated)
 * addresses and heap blocks. Phase 5.1 adds freed-block value display
 * (last-known values shown dimmed) for debugging use-after-free
 * scenarios, and pointer chain indicators for pointer-to-pointer
 * variables. Codevi never draws a real hardware memory map — every
 * address is a labeled, made-up identifier (S001, H002[1], ...)
 * assigned by MemoryModel.
 */
export function MemoryPanel() {
  const currentStep = useExecutionStore((state) => state.currentStep);
  const activeFrame = currentStep?.callStack.find((frame) => frame.isActive) ?? null;
  const heap = currentStep?.heap ?? [];
  const [collapsedPaths, setCollapsedPaths] = useState<Set<string>>(() => new Set());

  const togglePath = (path: string) => {
    setCollapsedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  if (!activeFrame) {
    return (
      <PanelShell title="Memory" icon={MemoryStick}>
        <div className="flex h-full items-center justify-center p-6 text-center text-sm text-fg-muted">
          Run or step through your program to see simulated memory here.
        </div>
      </PanelShell>
    );
  }

  const structVarSet = new Set(activeFrame.structVarNames ?? []);
  const structDefs = currentStep?.structDefs;
  const allVars = { ...activeFrame.parameters, ...activeFrame.locals };
  const stackEntries = Object.entries(allVars).map(([name, value]) => ({
    name,
    value,
    isStruct: structVarSet.has(name) && value.kind === "pointer",
    address: structVarSet.has(name)
      ? getCanonicalStructAddress(value, activeFrame.addresses[name])
      : activeFrame.addresses[name],
  }));

  /** Resolve a pointer chain for display: pp → p → x (or pptr → ptr → s1) */
  function resolvePointerChain(name: string, maxDepth = 4): string {
    let current = allVars[name];
    const parts: string[] = [name];
    let depth = 0;
    while (current?.kind === "pointer" && current.target && depth < maxDepth) {
      const targetAddr = formatAddress(current.target);
      // Find a stack variable at this target address
      const targetEntry = stackEntries.find(
        (e) => e.address && formatAddress(e.address) === targetAddr && e.name !== parts[parts.length - 1],
      );
      if (targetEntry) {
        parts.push(targetEntry.name);
        if (targetEntry.isStruct) break;
        current = targetEntry.value;
      } else {
        parts.push(targetAddr);
        break;
      }
      depth++;
    }
    return parts.length > 1 ? parts.join(" → ") : "";
  }

  const renderMemberMemoryRows = (members: ReturnType<typeof buildStructMemberEntries>) =>
    members.map((m) => (
      <tr key={m.path} className="border-t border-border/60 font-mono text-xs bg-surface/40">
        <td className="px-2 py-1 text-fg-muted">{m.address ? formatAddress(m.address) : "—"}</td>
        <td
          className={`py-1 pr-2 text-fg ${m.kind === "struct" ? "cursor-pointer select-none" : ""}`}
          style={{ paddingLeft: `${8 + m.depth * 14}px` }}
          onClick={() => m.kind === "struct" && togglePath(m.path)}
        >
          {m.kind === "struct" && (
            <span className="mr-1 text-[10px] text-accent">{m.collapsed ? "▶" : "▼"}</span>
          )}
          {m.name}
          <span className="ml-1.5 text-[10px] text-fg-muted">{m.typeStr}</span>
        </td>
        <td className="px-2 py-1 text-fg">
          {m.kind === "pointer" ? (
            m.pointerTarget ? (
              <span>
                {formatAddress(m.pointerTarget)}
                <span className="text-fg-muted"> → {formatAddress(m.pointerTarget)}</span>
              </span>
            ) : (
              <span className="text-fg-muted">NULL</span>
            )
          ) : m.kind === "array" && m.arrayValues ? (
            <div className="flex gap-1 flex-wrap">
              {m.arrayValues.map((elem, i) => {
                const cols = m.is2D ? (m.cols ?? 1) : 1;
                const coord = m.is2D ? `[${Math.floor(i / cols)}][${i % cols}]` : `[${i}]`;
                return (
                  <span
                    key={i}
                    className="inline-flex items-center rounded bg-surface-raised px-1.5 py-0.5 text-[10px] text-fg-muted font-mono"
                  >
                    {coord}={formatExecutionValue(elem)}
                  </span>
                );
              })}
            </div>
          ) : m.kind === "struct" ? (
            <span className="text-fg-muted text-[11px]">nested struct</span>
          ) : m.value ? (
            <span>{formatExecutionValue(m.value)}</span>
          ) : null}
        </td>
      </tr>
    ));

  return (
    <PanelShell title="Memory" icon={MemoryStick}>
      <div className="flex h-full flex-col overflow-auto">
        <div className="shrink-0 border-b border-border px-2 py-1.5 text-[11px] text-fg-muted">
          Simulated addresses — not real hardware memory.
        </div>

        <div className="shrink-0 border-b border-border px-2 py-1 text-[11px] font-medium uppercase tracking-wide text-fg-muted">
          Stack
        </div>
        {stackEntries.length === 0 ? (
          <p className="px-2 py-2 text-sm text-fg-muted">Nothing on the stack yet.</p>
        ) : (
          <table className="w-full shrink-0 text-left text-sm">
            <tbody>
              {stackEntries.map(({ name, value, isStruct, address }) => {
                if (isStruct && value.kind === "pointer") {
                  const structName = extractStructTag(value.type);
                  const def = structDefs?.[structName];
                  const isCollapsed = collapsedPaths.has(name);
                  const members =
                    !isCollapsed && def
                      ? buildStructMemberEntries(
                          def,
                          value.structValues ?? [],
                          address,
                          structDefs,
                          collapsedPaths,
                          name,
                        )
                      : [];
                  return (
                    <Fragment key={name}>
                      <tr
                        onClick={() => togglePath(name)}
                        className="border-t border-border font-mono cursor-pointer select-none"
                      >
                        <td className="px-2 py-1 text-fg-muted">{address ? formatAddress(address) : "—"}</td>
                        <td className="px-2 py-1 text-fg">
                          <span className="mr-1 text-[10px] text-accent">{isCollapsed ? "▶" : "▼"}</span>
                          {name}
                          <span className="ml-1.5 text-[10px] text-fg-muted">struct {structName}</span>
                        </td>
                        <td className="px-2 py-1 text-fg-muted text-xs">
                          {def ? `${def.slotCount} slots` : "struct"}
                        </td>
                      </tr>
                      {renderMemberMemoryRows(members)}
                    </Fragment>
                  );
                }

                if (value.kind === "array" && isStructArrayType(value.type)) {
                  const structName = extractStructTag(value.type);
                  const def = structDefs?.[structName];
                  const slotStride = def?.slotCount ?? 1;
                  const isCollapsed = collapsedPaths.has(name);
                  const is2D = Boolean(value.dimensions && value.dimensions.length === 2);
                  const cols = is2D ? value.dimensions![1] : 1;

                  return (
                    <Fragment key={name}>
                      <tr
                        onClick={() => togglePath(name)}
                        className="border-t border-border font-mono cursor-pointer select-none"
                      >
                        <td className="px-2 py-1 text-fg-muted">{address ? formatAddress(address) : "—"}</td>
                        <td className="px-2 py-1 text-fg">
                          <span className="mr-1 text-[10px] text-accent">{isCollapsed ? "▶" : "▼"}</span>
                          {name}
                          <span className="ml-1.5 text-[10px] text-fg-muted">{value.type}</span>
                        </td>
                        <td className="px-2 py-1 text-fg-muted text-xs">{value.length} elements</td>
                      </tr>
                      {!isCollapsed &&
                        Array.from({ length: value.length }).map((_, idx) => {
                          const coord = is2D ? `[${Math.floor(idx / cols)}][${idx % cols}]` : `[${idx}]`;
                          const elemPath = `${name}${coord}`;
                          const elemCollapsed = collapsedPaths.has(elemPath);
                          const elemOffset = idx * slotStride;
                          const elemAddr: Address | undefined = address
                            ? { ...address, slot: address.slot + elemOffset }
                            : undefined;
                          const elemMembers =
                            !elemCollapsed && def
                              ? buildStructMemberEntries(
                                  def,
                                  value.values,
                                  elemAddr,
                                  structDefs,
                                  collapsedPaths,
                                  elemPath,
                                  elemOffset,
                                  2,
                                )
                              : [];
                          return (
                            <Fragment key={elemPath}>
                              <tr
                                onClick={() => togglePath(elemPath)}
                                className="border-t border-border/60 font-mono text-xs cursor-pointer select-none bg-surface/40"
                              >
                                <td className="px-2 py-1 text-fg-muted">
                                  {elemAddr ? formatAddress(elemAddr) : "—"}
                                </td>
                                <td className="py-1 pr-2 text-fg" style={{ paddingLeft: "22px" }}>
                                  <span className="mr-1 text-[10px] text-accent">
                                    {elemCollapsed ? "▶" : "▼"}
                                  </span>
                                  {coord}
                                  <span className="ml-1.5 text-[10px] text-fg-muted">struct {structName}</span>
                                </td>
                                <td className="px-2 py-1 text-fg-muted">
                                  {def ? `${def.slotCount} slots` : "element"}
                                </td>
                              </tr>
                              {renderMemberMemoryRows(elemMembers)}
                            </Fragment>
                          );
                        })}
                    </Fragment>
                  );
                }

                const chain = value.kind === "pointer" ? resolvePointerChain(name) : "";
                return (
                  <tr key={name} className="border-t border-border font-mono">
                    <td className="px-2 py-1 text-fg-muted">{address ? formatAddress(address) : "—"}</td>
                    <td className="px-2 py-1 text-fg">{name}</td>
                    <td className="px-2 py-1 text-fg">
                      {formatExecutionValue(value)}
                      {value.kind === "pointer" && value.target && (
                        <span className="text-fg-muted"> → {formatAddress(value.target)}</span>
                      )}
                      {value.kind === "pointer" && !value.target && (
                        <span className="text-danger/70"> (invalid/freed)</span>
                      )}
                      {chain && <div className="text-[10px] text-accent">{chain}</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        <div className="mt-2 shrink-0 border-y border-border px-2 py-1 text-[11px] font-medium uppercase tracking-wide text-fg-muted">
          Heap
        </div>
        {heap.length === 0 ? (
          <p className="px-2 py-2 text-sm text-fg-muted">No heap allocations yet.</p>
        ) : (
          <div className="flex flex-col gap-1.5 p-2">
            {heap.map((block) => {
              // Find all stack pointers (and struct pointer members) referencing this block
              const referencingPtrs: string[] = [];
              for (const e of stackEntries) {
                if (
                  !e.isStruct &&
                  e.value.kind === "pointer" &&
                  e.value.target &&
                  e.value.target.space === "heap" &&
                  e.value.target.id === block.address.id
                ) {
                  referencingPtrs.push(e.name);
                } else if (e.isStruct && e.value.kind === "pointer" && structDefs) {
                  const def = structDefs[extractStructTag(e.value.type)];
                  if (def) {
                    const members = buildStructMemberEntries(
                      def,
                      e.value.structValues ?? [],
                      e.address,
                      structDefs,
                      new Set(),
                      e.name,
                    );
                    for (const m of members) {
                      if (
                        m.kind === "pointer" &&
                        m.pointerTarget &&
                        m.pointerTarget.space === "heap" &&
                        m.pointerTarget.id === block.address.id
                      ) {
                        referencingPtrs.push(m.path);
                      }
                    }
                  }
                }
              }

              return (
                <div
                  key={formatAddress(block.address)}
                  className={`rounded border px-2 py-1.5 font-mono text-xs ${
                    block.active
                      ? "border-border bg-surface-raised"
                      : "border-danger/30 bg-surface-raised/40 text-fg-muted"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span className={`font-medium ${block.active ? "text-fg" : "text-fg-muted"}`}>
                      {formatAddress(block.address)}
                    </span>
                    <span>
                      {block.byteSize} bytes · {block.origin}
                    </span>
                    <span className={`ml-auto ${block.active ? "text-accent" : "text-danger"}`}>
                      {block.active ? "active" : "freed"}
                    </span>
                  </div>
                  {referencingPtrs.length > 0 && (
                    <div className="mt-0.5 text-accent">
                      ← {referencingPtrs.join(", ")}
                    </div>
                  )}
                  <div className={`mt-0.5 ${block.active ? "" : "text-fg-muted/60"}`}>
                    values: [{block.values.map((v) => formatExecutionValue(v)).join(", ")}]
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </PanelShell>
  );
}
