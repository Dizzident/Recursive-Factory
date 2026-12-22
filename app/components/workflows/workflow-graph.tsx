/** One workflow drawn as a graph with a token per piece of work, plus the same information as a list. */
import { layoutGraph, TONES } from "@/lib/workflows/view/model";
import type { StepCounts } from "@/lib/workflows/view/model";
import type { PlacedToken } from "@/lib/workflows/view/controller";
import type { StepDefinition } from "@/lib/workflows/types";

const NODE_W = 150;
const NODE_H = 48;
const GAP_X = 46;
const GAP_Y = 46;

export function WorkflowGraph({
  name,
  steps,
  tokens,
  counts,
  projectId,
  still = false
}: {
  name: string;
  steps: StepDefinition[];
  tokens: PlacedToken[];
  counts?: Record<string, StepCounts>;
  projectId: string;
  /** Reduced motion: state changes only. */
  still?: boolean;
}) {
  const graph = layoutGraph(steps);
  const at = new Map(graph.nodes.map((node) => [node.id, { x: node.column * (NODE_W + GAP_X), y: node.row * (NODE_H + GAP_Y) + 14 }]));
  const width = graph.columns * (NODE_W + GAP_X) - GAP_X;
  const height = graph.rows * (NODE_H + GAP_Y) + 14;
  const stacked = new Map<string, number>();

  return (
    <figure className="space-y-2">
      <div className="overflow-x-auto">
        <svg viewBox={`-4 0 ${width + 8} ${height}`} width={width + 8} height={height} role="group" aria-label={`${name} workflow graph`}>
          {graph.edges.map((edge) => {
            const from = at.get(edge.from)!;
            const to = at.get(edge.to)!;
            const path = edge.back
              ? `M ${from.x + NODE_W / 2} ${from.y} C ${from.x} ${from.y - 34}, ${to.x + NODE_W} ${to.y - 34}, ${to.x + NODE_W / 2} ${to.y}`
              : `M ${from.x + NODE_W} ${from.y + NODE_H / 2} C ${from.x + NODE_W + GAP_X / 2} ${from.y + NODE_H / 2}, ${to.x - GAP_X / 2} ${to.y + NODE_H / 2}, ${to.x} ${to.y + NODE_H / 2}`;
            return <path key={`${edge.from}-${edge.to}-${edge.back}`} d={path} fill="none" stroke="var(--color-muted)" strokeOpacity={edge.back ? 0.35 : 0.6} strokeDasharray={edge.back ? "4 4" : undefined} />;
          })}
          {graph.nodes.map((node) => {
            const position = at.get(node.id)!;
            const count = counts?.[node.id];
            return (
              <g key={node.id} transform={`translate(${position.x} ${position.y})`}>
                <rect width={NODE_W} height={NODE_H} fill="var(--color-panelSoft)" stroke="var(--color-accent)" strokeOpacity={node.slot ? 0.25 : 0.7} strokeDasharray={node.slot ? "3 3" : undefined} />
                <text x={8} y={18} fontSize={11} fill="var(--color-text)">
                  {node.name.length > 22 ? `${node.name.slice(0, 21)}…` : node.name}
                </text>
                <text x={8} y={32} fontSize={9} fill="var(--color-muted)">
                  {node.slot ? "not yet available" : node.role}
                </text>
                {count ? (
                  <text x={8} y={43} fontSize={9} fill="var(--color-muted)">
                    {`q${count.queued} · run${count.working} · wait${count.waiting} · done${count.doneToday}`}
                  </text>
                ) : null}
              </g>
            );
          })}
          {tokens.map((token) => {
            const position = at.get(token.at);
            if (!position) return null;
            const index = stacked.get(token.at) ?? 0;
            stacked.set(token.at, index + 1);
            const tone = TONES[token.tone];
            const x = position.x + NODE_W - 10 - (index % 8) * 17;
            const y = position.y - 2 + Math.floor(index / 8) * 17;
            const text = `${token.title}: ${tone.label} at ${token.stepName}${token.reason ? `. ${token.reason}` : ""}`;
            return (
              <a key={token.id} href={`/projects/${projectId}/workflows/${token.runId}`} aria-label={text}>
                <g
                  data-token={token.id}
                  data-tone={token.tone}
                  style={{
                    transform: `translate(${x}px, ${y}px)`,
                    transition: still ? undefined : "transform 700ms ease-in-out, opacity 700ms",
                    opacity: token.moving === "exit" ? 0 : 1
                  }}
                >
                  <title>{text}</title>
                  <circle r={8} fill="var(--color-bg)" stroke={tone.color} strokeWidth={2} className={tone.pulse && !still ? "animate-pulse motion-reduce:animate-none" : undefined} />
                  <text textAnchor="middle" y={3.5} fontSize={10} fill={tone.color}>
                    {tone.symbol}
                  </text>
                </g>
              </a>
            );
          })}
        </svg>
      </div>
      <figcaption>
        {tokens.length ? (
          <ul className="space-y-1 text-xs" aria-label={`${name}: work in progress`}>
            {tokens
              .filter((token) => token.moving !== "exit")
              .map((token) => (
                <li key={token.id}>
                  <span aria-hidden="true" style={{ color: TONES[token.tone].color }}>
                    {TONES[token.tone].symbol}
                  </span>{" "}
                  <a href={`/projects/${projectId}/workflows/${token.runId}`}>{token.title}</a>
                  <span className="text-muted">
                    {" "}
                    — {token.stepName}, {TONES[token.tone].label}
                    {token.reason ? ` (${token.reason})` : ""}
                  </span>
                </li>
              ))}
          </ul>
        ) : (
          <p className="text-xs text-muted">Nothing in progress.</p>
        )}
      </figcaption>
    </figure>
  );
}
