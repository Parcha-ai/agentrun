// Everything the walk learns about the state at the current point, so parallel branches can each start from the same point.
export type BranchKnowledge = { available: Set<string> | null; unknowable: boolean; past: boolean; typed: Map<string, Record<string, unknown>>; probed: Map<string, unknown[]>; spread: Set<string>; files: Set<string> };

type BranchKnowledgeInputs = {
  reachability: { available: Set<string>; unknowable: boolean; past: boolean } | null;
  typedOutputs: Map<string, Record<string, unknown>>;
  probedSubtrees: Map<string, unknown[]>;
  spreadTaintedKeys: Set<string>;
  producedFiles: Set<string>;
};

export function branchKnowledge({
  reachability, typedOutputs, probedSubtrees, spreadTaintedKeys, producedFiles,
}: BranchKnowledgeInputs) {
  const snapshotKnowledge = (): BranchKnowledge => ({
    available: reachability ? new Set(reachability.available) : null, unknowable: reachability?.unknowable ?? true, past: reachability?.past ?? false,
    typed: new Map(typedOutputs), probed: new Map([...probedSubtrees].map(([key, values]) => [key, [...values]])),
    spread: new Set(spreadTaintedKeys), files: new Set(producedFiles),
  });
  const restoreKnowledge = (knowledge: BranchKnowledge): void => {
    if (reachability && knowledge.available) { reachability.available = new Set(knowledge.available); reachability.unknowable = knowledge.unknowable; reachability.past = knowledge.past; }
    typedOutputs.clear(); for (const [key, value] of knowledge.typed) typedOutputs.set(key, value);
    probedSubtrees.clear(); for (const [key, values] of knowledge.probed) probedSubtrees.set(key, [...values]);
    spreadTaintedKeys.clear(); for (const key of knowledge.spread) spreadTaintedKeys.add(key);
    producedFiles.clear(); for (const file of knowledge.files) producedFiles.add(file);
  };
  /** After a parallel node: each branch's own changes applied over the state before it; keys, files and shapes accumulate. */
  const mergeKnowledge = (before: BranchKnowledge, branches: BranchKnowledge[]): void => {
    restoreKnowledge(before);
    for (const branch of branches) {
      if (reachability && branch.available) for (const key of branch.available) reachability.available.add(key);
      for (const [key, value] of branch.typed) if (before.typed.get(key) !== value) typedOutputs.set(key, value);
      for (const key of before.typed.keys()) if (!branch.typed.has(key)) typedOutputs.delete(key);
      for (const [key, values] of branch.probed) if (before.probed.get(key)?.length !== values.length || before.probed.get(key)?.some((v, i) => v !== values[i])) probedSubtrees.set(key, [...values]);
      for (const key of branch.spread) spreadTaintedKeys.add(key);
      for (const file of branch.files) producedFiles.add(file);
    }
    // Every branch runs, so the state after holds what each one writes: the check goes on past the parallel, unless the state
    // before it, or a branch's own, is not known (a code node's keys are probed, not known).
    if (reachability) { reachability.unknowable = before.unknowable || branches.some((branch) => branch.unknowable); reachability.past = before.past || branches.some((branch) => branch.past); }
  };
  /** After a route node: one branch runs, so the state after holds what every branch leaves. A key some branch may not leave
   *  is not known; a key's shape is kept only when every branch leaves the same one. A file any branch produces is counted, as
   *  before. The check goes on past the route unless the state before it, or a branch's own, is not known. */
  const routeKnowledge = (before: BranchKnowledge, branches: BranchKnowledge[]): void => {
    restoreKnowledge(before);
    if (!branches.length) return;
    if (reachability) reachability.past = before.past || branches.some((branch) => branch.past);
    if (reachability && branches.every((branch) => branch.available)) {
      reachability.available = new Set([...branches[0].available!].filter((key) => branches.every((branch) => branch.available!.has(key))));
      reachability.unknowable = before.unknowable || branches.some((branch) => branch.unknowable);
    }
    typedOutputs.clear();
    for (const [key, value] of branches[0].typed) if (branches.every((branch) => branch.typed.get(key) === value)) typedOutputs.set(key, value);
    probedSubtrees.clear();
    for (const key of branches[0].probed.keys()) if (branches.every((branch) => branch.probed.has(key))) probedSubtrees.set(key, [...new Set(branches.flatMap((branch) => branch.probed.get(key)!))]);
    for (const branch of branches) { for (const key of branch.spread) spreadTaintedKeys.add(key); for (const file of branch.files) producedFiles.add(file); }
  };
  return { snapshotKnowledge, restoreKnowledge, mergeKnowledge, routeKnowledge };
}
