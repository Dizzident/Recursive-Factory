import Link from "next/link";

const tabs = [
  { key: "overview", label: "Overview", suffix: "" },
  { key: "sessions", label: "Sessions", suffix: "/sessions" },
  { key: "repositories", label: "Repositories", suffix: "/repositories" },
  { key: "docs", label: "Documentation", suffix: "/docs" },
  { key: "autonomy", label: "Autonomy", suffix: "/autonomy" },
  { key: "workflows", label: "Workflows", suffix: "/workflows" }
] as const;

export function ProjectSubNav({ projectId, active }: { projectId: string; active: (typeof tabs)[number]["key"] }) {
  return (
    <nav className="border-b border-accent bg-panelSoft px-4 py-3">
      <div className="flex flex-wrap items-center gap-7">
      {tabs.map((tab) => (
        <Link
          key={tab.key}
          href={`/projects/${projectId}${tab.suffix}`}
          className={`relative text-xs uppercase tracking-wider ${
            active === tab.key ? "text-accent" : "text-text hover:text-accent"
          }`}
        >
          {tab.label}
          {active === tab.key ? <span className="absolute bottom-[-13px] left-0 h-[2px] w-full bg-accent shadow-[0_0_8px_#00e5ff]" /> : null}
        </Link>
      ))}
      </div>
    </nav>
  );
}
