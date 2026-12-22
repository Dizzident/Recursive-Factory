/** What changed between two pictures of the graph, as movements. Pure. */
import type { Graph, Token } from "@/lib/workflows/view/model";

export type Transition =
  | { kind: "enter"; token: Token }
  | { kind: "move" | "handback"; token: Token; from: string }
  | { kind: "stay"; token: Token }
  | { kind: "exit"; token: Token; to?: string };

function reaches(graph: Graph, from: string, to: string, seen = new Set<string>()): boolean {
  if (from === to) return true;
  seen.add(from);
  return graph.edges.some((edge) => !edge.back && edge.from === from && !seen.has(edge.to) && reaches(graph, edge.to, to, seen));
}

/**
 * A new token takes over from a vanished token of its run: forwards along the edges, or backwards when the run's
 * hand-back count rose. Several may split off one, and several may merge into one (they exit towards it).
 */
export function diffTokens(previous: readonly Token[], next: readonly Token[], graph: Graph): Transition[] {
  const before = new Map(previous.map((token) => [token.id, token]));
  const after = new Set(next.map((token) => token.id));
  const gone = previous.filter((token) => !after.has(token.id));
  const taken = new Set<string>();
  const transitions: Transition[] = next.map((token) => {
    if (before.has(token.id)) return { kind: "stay", token };
    const mine = gone.filter((old) => old.runId === token.runId);
    const back = mine.find((old) => token.rounds > old.rounds && reaches(graph, token.stepId, old.stepId));
    const source = back ?? mine.find((old) => reaches(graph, old.stepId, token.stepId));
    if (!source) return { kind: "enter", token };
    taken.add(source.id);
    return { kind: back ? "handback" : "move", token, from: source.stepId };
  });
  for (const old of gone) {
    if (taken.has(old.id)) continue;
    const target = next.find((token) => token.runId === old.runId && reaches(graph, old.stepId, token.stepId));
    transitions.push({ kind: "exit", token: old, to: target?.stepId });
  }
  return transitions;
}
