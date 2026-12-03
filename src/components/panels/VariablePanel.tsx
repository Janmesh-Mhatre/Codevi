import { Fragment, useState } from "react";
import { Braces } from "lucide-react";
import { PanelShell } from "../common/PanelShell";
import { useExecutionStore } from "../../state/executionStore";
import { formatExecutionValue } from "../../execution/utils/formatValue";
import { formatAddress, type Address } from "../../memory/memory";
import { useChangedKeys } from "../../execution/utils/useChangedKeys";
import type { PointerRelationship } from "../../execution/models/executionTypes";
import {
  buildStructMemberEntries,
  extractStructTag,
  getCanonicalStructAddress,
  isStructArrayType,
} from "./structPanelHelpers";

/**
 * Live as of Phase 4, enhanced in Phase 6 with pointer target/status
 * details and array element display. Reads the active call frame's
 * parameters and locals straight off executionStore's currentStep.
 */
export function VariablePanel() {
  const status = useExecutionStore((state) => state.status);
  const currentStep = useExecutionStore((state) => state.currentStep);
  const activeFrame = currentStep?.callStack.find((frame) => frame.isActive) ?? null;
  const pointerView = currentStep?.pointerView;
  const changed = useChangedKeys(activeFrame ? { ...activeFrame.parameters, ...activeFrame.locals } : {});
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
      <PanelShell title="Variables" icon={Braces}>
        <div className="flex h-full items-center justify-center p-6 text-center text-sm text-fg-muted">
          {status === "idle"
            ? "Run or step through your program to see variable values here."
            : "No variables in scope right now."}
        </div>
      </PanelShell>
    );
  }

  const entries = [
    ...Object.entries(activeFrame.parameters).map(([name, value]) => ({ name, value, kind: "parameter" as const })),
    ...Object.entries(activeFrame.locals).map(([name, value]) => ({ name, value, kind: "local" as const })),
  ];

  // Build a lookup from pointer name to its relationship data
  const ptrRelMap = new Map<string, PointerRelationship>();
  if (pointerView) {
    for (const rel of pointerView.relationships) {
      ptrRelMap.set(rel.pointerName, rel);
    }
  }

  const structVarSet = new Set(activeFrame.structVarNames ?? []);
  const structDefs = currentStep?.structDefs;
  const heap = currentStep?.heap ?? [];

  // Map canonical addresses to variable names for pointer-member target resolution
  const addrToName = new Map<string, string>();
  for (const { name, value } of entries) {
    const addr = structVarSet.has(name)
      ? getCanonicalStructAddress(value, activeFrame.addresses[name])
      : activeFrame.addresses[name];
    if (addr) {
      addrToName.set(formatAddress(addr), name);
    }
  }

  const resolvePtrInfo = (target: Address | null | undefined): { label: string; status: "valid" | "null" | "freed" } => {
    if (!target) return { label: "NULL", status: "null" };
    const addrStr = formatAddress(target);
    if (target.space === "heap") {
      const block = heap.find((b) => b.address.id === target.id);
      if (block && !block.active) return { label: `→ ${addrStr} (freed)`, status: "freed" };
      return { label: `→ ${addrStr}`, status: "valid" };
    }
    const targetName = addrToName.get(addrStr);
    return { label: targetName ? `→ ${addrStr} (${targetName})` : `→ ${addrStr}`, status: "valid" };
  };

  const renderMemberRows = (members: ReturnType<typeof buildStructMemberEntries>) =>
    members.map((m) => {
      const indentPx = 8 + m.depth * 14;
      const ptrInfo = m.kind === "pointer" ? resolvePtrInfo(m.pointerTarget) : null;
      return (
        <tr key={m.path} className="border-t border-border/60 font-mono text-xs bg-surface/40">
          <td
            className={`py-1 pr-2 text-fg ${m.kind === "struct" ? "cursor-pointer select-none" : ""}`}
            style={{ paddingLeft: `${indentPx}px` }}
            onClick={() => m.kind === "struct" && togglePath(m.path)}
          >
            {m.kind === "struct" && (
              <span className="mr-1 text-[10px] text-accent">{m.collapsed ? "▶" : "▼"}</span>
            )}
            {m.name}
          </td>
          <td className="px-2 py-1 text-fg-muted">{m.typeStr}</td>
          <td className="px-2 py-1 text-fg">
            {m.kind === "pointer" && ptrInfo ? (
              <span>{ptrInfo.label}</span>
            ) : m.kind === "array" && m.arrayValues ? (
              <div className="flex gap-1 flex-wrap">
                {m.arrayValues.map((elem, i) => {
                  const cols = m.is2D ? (m.cols ?? 1) : 1;
                  const coord = m.is2D ? `[${Math.floor(i / cols)}][${i % cols}]` : `[${i}]`;
                  const slotAddr = m.address ? formatAddress({ ...m.address, slot: m.address.slot + i }) : undefined;
                  return (
                    <span
                      key={i}
                      className="inline-flex items-center rounded bg-surface-raised px-1.5 py-0.5 text-[10px] text-fg-muted font-mono"
                      title={slotAddr ? `Slot address: ${slotAddr}` : undefined}
                    >
                      {coord} = {formatExecutionValue(elem)}
                    </span>
                  );
                })}
              </div>
            ) : m.kind === "struct" ? (
              <span className="text-fg-muted text-[11px]">struct</span>
            ) : m.value ? (
              <span>{formatExecutionValue(m.value)}</span>
            ) : null}
            {m.address && (
              <span
                className="ml-2 text-[10px] text-fg-muted/75 font-mono"
                title={`Simulated location: ${formatAddress(m.address)}`}
              >
                @{formatAddress(m.address)}
              </span>
            )}
          </td>
          <td className="px-2 py-1">
            {m.kind === "pointer" && ptrInfo ? (
              <span
                className={`rounded-full px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide ${
                  ptrInfo.status === "valid"
                    ? "bg-accent/15 text-accent"
                    : ptrInfo.status === "null"
                      ? "bg-surface-raised text-fg-muted"
                      : "bg-danger/15 text-danger"
                }`}
              >
                {ptrInfo.status}
              </span>
            ) : (
              <span className="text-[10px] text-fg-muted">member</span>
            )}
          </td>
        </tr>
      );
    });

  return (
    <PanelShell title="Variables" icon={Braces}>
      <div className="flex h-full flex-col overflow-auto">
        <div className="shrink-0 border-b border-border px-2 py-1.5 font-mono text-[11px] text-fg-muted">
          {activeFrame.functionName}()
        </div>
        {entries.length === 0 ? (
          <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-fg-muted">
            No variables declared yet at this point.
          </div>
        ) : (
          <table className="w-full flex-1 text-left text-sm">
            <thead>
              <tr className="text-[11px] uppercase tracking-wide text-fg-muted">
                <th className="px-2 py-1 font-medium">Name</th>
                <th className="px-2 py-1 font-medium">Type</th>
                <th className="px-2 py-1 font-medium">Value</th>
                <th className="px-2 py-1 font-medium">Info</th>
              </tr>
            </thead>
            <tbody>
              {entries.map(({ name, value, kind }) => {
                const isStruct = structVarSet.has(name) && value.kind === "pointer";
                const isStructArr = value.kind === "array" && isStructArrayType(value.type);
                const rel = ptrRelMap.get(name);
                const isPtr = !isStruct && value.kind === "pointer";
                const isArr = !isStructArr && value.kind === "array";
                const ownAddress = isStruct
                  ? getCanonicalStructAddress(value, activeFrame.addresses[name])
                  : activeFrame.addresses[name];

                if (isStruct && value.kind === "pointer") {
                  const structName = extractStructTag(value.type);
                  const def = structDefs?.[structName];
                  const isCollapsed = collapsedPaths.has(name);
                  const members =
                    !isCollapsed && def
                      ? buildStructMemberEntries(
                          def,
                          value.structValues ?? [],
                          ownAddress,
                          structDefs,
                          collapsedPaths,
                          name,
                        )
                      : [];
                  return (
                    <Fragment key={name}>
                      <tr
                        onClick={() => togglePath(name)}
                        className={`border-t border-border font-mono cursor-pointer select-none transition-colors duration-500 ${
                          changed.has(name) ? "bg-active/20" : ""
                        }`}
                      >
                        <td className="px-2 py-1 text-fg">
                          <span className="mr-1 text-[10px] text-accent">{isCollapsed ? "▶" : "▼"}</span>
                          {name}
                        </td>
                        <td className="px-2 py-1 text-fg-muted">struct {structName}</td>
                        <td className="px-2 py-1 text-fg">
                          <span className="text-fg-muted text-[11px]">
                            {def ? `${def.fields.length} members` : "struct"}
                          </span>
                          {ownAddress && (
                            <span
                              className="ml-2 text-[10px] text-fg-muted/75 font-mono"
                              title={`Simulated location: ${formatAddress(ownAddress)}`}
                            >
                              @{formatAddress(ownAddress)}
                            </span>
                          )}
                        </td>
                        <td className="px-2 py-1">
                          <span className="text-[10px] text-fg-muted">{kind}</span>
                        </td>
                      </tr>
                      {renderMemberRows(members)}
                    </Fragment>
                  );
                }

                if (isStructArr && value.kind === "array") {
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
                        className={`border-t border-border font-mono cursor-pointer select-none transition-colors duration-500 ${
                          changed.has(name) ? "bg-active/20" : ""
                        }`}
                      >
                        <td className="px-2 py-1 text-fg">
                          <span className="mr-1 text-[10px] text-accent">{isCollapsed ? "▶" : "▼"}</span>
                          {name}
                        </td>
                        <td className="px-2 py-1 text-fg-muted">{value.type}</td>
                        <td className="px-2 py-1 text-fg">
                          <span className="text-fg-muted text-[11px]">{value.length} elements</span>
                          {ownAddress && (
                            <span
                              className="ml-2 text-[10px] text-fg-muted/75 font-mono"
                              title={`Simulated location: ${formatAddress(ownAddress)}`}
                            >
                              @{formatAddress(ownAddress)}
                            </span>
                          )}
                        </td>
                        <td className="px-2 py-1">
                          <span className="text-[10px] text-fg-muted">{kind}</span>
                        </td>
                      </tr>
                      {!isCollapsed &&
                        Array.from({ length: value.length }).map((_, idx) => {
                          const coord = is2D ? `[${Math.floor(idx / cols)}][${idx % cols}]` : `[${idx}]`;
                          const elemPath = `${name}${coord}`;
                          const elemCollapsed = collapsedPaths.has(elemPath);
                          const elemOffset = idx * slotStride;
                          const elemAddr: Address | undefined = ownAddress
                            ? { ...ownAddress, slot: ownAddress.slot + elemOffset }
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
                                <td className="py-1 pr-2 text-fg" style={{ paddingLeft: "22px" }}>
                                  <span className="mr-1 text-[10px] text-accent">
                                    {elemCollapsed ? "▶" : "▼"}
                                  </span>
                                  {coord}
                                </td>
                                <td className="px-2 py-1 text-fg-muted">struct {structName}</td>
                                <td className="px-2 py-1 text-fg">
                                  {elemAddr && (
                                    <span className="text-[10px] text-fg-muted/75 font-mono">
                                      @{formatAddress(elemAddr)}
                                    </span>
                                  )}
                                </td>
                                <td className="px-2 py-1">
                                  <span className="text-[10px] text-fg-muted">element</span>
                                </td>
                              </tr>
                              {renderMemberRows(elemMembers)}
                            </Fragment>
                          );
                        })}
                    </Fragment>
                  );
                }

                return (
                  <tr
                    key={name}
                    className={`border-t border-border font-mono transition-colors duration-500 ${
                      changed.has(name) ? "bg-active/20" : ""
                    }`}
                  >
                    <td className="px-2 py-1 text-fg">{name}</td>
                    <td className="px-2 py-1 text-fg-muted">
                      {value.type}
                      {isPtr && " *"}
                    </td>
                    <td className="px-2 py-1 text-fg">
                      {isPtr && "→ "}
                      {formatExecutionValue(value)}
                      {/* Pointer target details */}
                      {isPtr && rel && rel.status !== "null" && rel.targetName && (
                        <span className="ml-1.5 text-[10px] text-accent">
                          ({rel.targetName})
                        </span>
                      )}
                      {/* Variable / Array location */}
                      {ownAddress && (
                        <span
                          className="ml-2 text-[10px] text-fg-muted/75 font-mono"
                          title={`Simulated location: ${formatAddress(ownAddress)}`}
                        >
                          @{formatAddress(ownAddress)}
                        </span>
                      )}
                      {/* Array elements inline */}
                      {isArr && value.kind === "array" && value.values.length > 0 && (() => {
                        const is2D = Boolean(value.dimensions && value.dimensions.length === 2);
                        const cols = is2D ? value.dimensions![1] : 1;

                        return (
                          <div className="mt-0.5 flex gap-1 flex-wrap">
                            {value.values.map((elem, i) => {
                              const r = is2D ? Math.floor(i / cols) : 0;
                              const c = is2D ? i % cols : i;
                              const coord = is2D ? `[${r}][${c}]` : `[${i}]`;
                              const slotAddr = ownAddress ? formatAddress({ ...ownAddress, slot: i }) : undefined;

                              return (
                                <span
                                  key={i}
                                  className="inline-flex items-center rounded bg-surface-raised px-1.5 py-0.5 text-[10px] text-fg-muted font-mono"
                                  title={slotAddr ? `Slot address: ${slotAddr}` : undefined}
                                >
                                  {coord} = {formatExecutionValue(elem)}
                                </span>
                              );
                            })}
                          </div>
                        );
                      })()}
                    </td>
                    <td className="px-2 py-1">
                      {isPtr && rel ? (
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide ${
                            rel.status === "valid" ? "bg-accent/15 text-accent" :
                            rel.status === "null" ? "bg-surface-raised text-fg-muted" :
                            "bg-danger/15 text-danger"
                          }`}
                        >
                          {rel.status}
                        </span>
                      ) : isArr ? (
                        <span className="text-[10px] text-fg-muted">{kind}</span>
                      ) : (
                        <span className="text-[10px] text-fg-muted">{kind}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </PanelShell>
  );
}
