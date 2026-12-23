import Link from "next/link";

import { DeveloperProfileForm } from "@/components/developer-profile-form";
import { EmptyState } from "@/components/empty-state";
import { ListPager } from "@/components/list-pager";
import { requireRole } from "@/lib/auth";
import {
  CHECK_LABELS,
  DEFAULT_UNMATCHED,
  MODE_HELP,
  MODE_LABELS,
  readableContent,
  RESULT_LABELS,
  RULE_CHECKS,
  RULE_MODES,
  UNMATCHED_MODES
} from "@/lib/developer-profile";
import { parseListParams } from "@/lib/list-query";
import { adminOrMemberScope } from "@/lib/list-scope";
import { getLogger, serializeError } from "@/lib/logging/logger";
import {
  countDeveloperProfileVersions,
  getDeveloperProfile,
  getDeveloperProfileVersion,
  listAllProjects,
  listProjectsForUser,
  listUsers,
  pageDeveloperProfileVersions
} from "@/lib/mock-db";
import { formatTimestamp } from "@/lib/playbooks/view";
import type { DeveloperProfile, DeveloperProfileContent } from "@/lib/types";
import { saveDeveloperProfileAction } from "./actions";

const PATH = "/playbooks/developer-profile";
const logger = getLogger("page.developer-profile");
const message = "border px-3 py-2 text-sm";

type Query = Record<string, string | string[] | undefined>;

function ContentTable({ content }: { content: DeveloperProfileContent }) {
  return (
    <div className="space-y-2">
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="text-xs uppercase tracking-wider text-muted">
            <tr>
              <th className="px-2 py-2">Language</th>
              <th className="px-2 py-2">File names</th>
              <th className="px-2 py-2">Rules</th>
            </tr>
          </thead>
          <tbody>
            {content.languages.map((language) => (
              <tr key={language.name} className="border-t border-neutral-900 align-top">
                <td className="px-2 py-2 font-semibold">{language.name}</td>
                <td className="px-2 py-2 text-xs">{language.patterns.join(", ")}</td>
                <td className="px-2 py-2 text-xs">
                  {language.rules.length ? (
                    <ul className="space-y-1">
                      {language.rules.map((rule) => (
                        <li key={rule.text}>
                          {rule.text}{" "}
                          <span className="text-muted">
                            • {MODE_LABELS[rule.mode]} • {rule.check ? `Checked by ${CHECK_LABELS[rule.check]}` : RESULT_LABELS.not_checked}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <span className="text-muted">No rules.</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-sm">Files that match no language: {MODE_LABELS[content.unmatched]}.</p>
    </div>
  );
}

export default async function DeveloperProfilePage({ searchParams }: { searchParams: Promise<Query> }) {
  const user = await requireRole(["power_user", "admin"]);
  const params = await searchParams;
  const projects = user.role === "admin" ? listAllProjects() : listProjectsForUser(user.id);
  const requested = typeof params.projectId === "string" ? params.projectId : undefined;
  const project = requested ? projects.find((entry) => entry.id === requested) : projects[0];

  const header = (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold uppercase tracking-wider">Developer Profile</h1>
          <p className="text-sm text-muted">
            The languages a project allows, and rules for each. Saved text is given to the agents that plan and build. Only the files a session changed are checked.
          </p>
        </div>
        <Link href="/playbooks" className="rf-button-secondary">
          Back to Playbooks
        </Link>
      </div>
      {projects.length ? (
        <nav aria-label="Projects" className="flex flex-wrap gap-2">
          {projects.map((entry) => (
            <Link
              key={entry.id}
              href={`${PATH}?projectId=${encodeURIComponent(entry.id)}`}
              aria-current={entry.id === project?.id ? "page" : undefined}
              className={entry.id === project?.id ? "border border-accent bg-accent px-3 py-1.5 text-xs uppercase text-black" : "rf-button-secondary"}
            >
              {entry.name}
            </Link>
          ))}
        </nav>
      ) : null}
    </>
  );

  if (!project) {
    return (
      <section className="space-y-6">
        {header}
        {requested ? (
          <p role="alert" className={`${message} border-danger bg-danger/10 text-danger`}>
            You do not have access to that project, or it no longer exists. Choose a project above, or ask an administrator.
          </p>
        ) : (
          <EmptyState title="No projects" description="A developer profile belongs to a project. Create a project, or ask to be added to one." />
        )}
      </section>
    );
  }

  let profile: DeveloperProfile | undefined;
  let content: DeveloperProfileContent | undefined;
  let unreadable: boolean;
  try {
    profile = getDeveloperProfile(project.id);
    content = profile ? readableContent(profile) : undefined;
    unreadable = Boolean(profile) && !content;
  } catch (error) {
    logger.warn("developer profile could not be read", { projectId: project.id, userId: user.id, error: serializeError(error) });
    unreadable = true;
  }

  const scope = adminOrMemberScope(user);
  const history = pageDeveloperProfileVersions(scope, project.id, parseListParams("plain", params).page);
  const total = countDeveloperProfileVersions(scope, project.id);
  const names = new Map(listUsers().map((entry) => [entry.id, entry.username]));
  const wanted = typeof params.version === "string" ? Number(params.version) : undefined;
  const shown = wanted !== undefined && Number.isInteger(wanted) ? getDeveloperProfileVersion(project.id, wanted) : undefined;
  const shownContent = shown ? readableContent(shown.content) : undefined;
  const options = <T extends keyof typeof MODE_LABELS>(values: readonly T[]) => values.map((value) => ({ value, label: MODE_LABELS[value] }));

  return (
    <section className="space-y-6">
      {header}

      {unreadable ? (
        <p role="alert" className={`${message} border-danger bg-danger/10 text-danger`}>
          The saved profile could not be read. Finished work goes to a person until it is repaired. Tell an administrator.
        </p>
      ) : null}
      {wanted !== undefined && !shownContent ? (
        <p role="alert" className={`${message} border-warning bg-warning/10 text-warning`}>
          That version could not be shown. Choose one from the history below.
        </p>
      ) : null}

      <div className="rf-panel space-y-2 p-4 text-sm">
        <h2 className="text-lg font-semibold uppercase tracking-wider text-accent">What the modes do</h2>
        <dl className="space-y-1">
          {UNMATCHED_MODES.map((mode) => (
            <div key={mode}>
              <dt className="inline font-semibold">{MODE_LABELS[mode]}: </dt>
              <dd className="inline text-muted">{MODE_HELP[mode]}</dd>
            </div>
          ))}
        </dl>
        <p className="text-muted">
          A rule is Report or Enforce. Only a rule that names a check can be enforced: a rule without one is advice to the agents and shows as {RESULT_LABELS.not_checked}. Note only is
          for files that match no language. Administrators and power users may tighten the profile; only administrators may loosen it.
        </p>
      </div>

      {shown && shownContent ? (
        <div className="rf-panel space-y-2 p-4">
          <h2 className="text-lg font-semibold uppercase tracking-wider text-accent">Version {shown.number}</h2>
          <ContentTable content={shownContent} />
        </div>
      ) : null}

      <div className="rf-panel space-y-3 p-4">
        <h2 className="text-lg font-semibold uppercase tracking-wider text-accent">{profile ? `In force: version ${profile.version}` : "In force"}</h2>
        {content ? <ContentTable content={content} /> : !unreadable ? <EmptyState title="No developer profile" description="Nothing is limited yet. Add a language below and save." /> : null}
      </div>

      {unreadable ? null : (
        <div className="rf-panel space-y-3 p-4">
          <h2 className="text-lg font-semibold uppercase tracking-wider text-accent">Edit</h2>
          <DeveloperProfileForm
            key={project.id}
            action={saveDeveloperProfileAction}
            projectId={project.id}
            version={profile?.version ?? 0}
            content={content}
            defaultUnmatched={DEFAULT_UNMATCHED}
            ruleModes={options(RULE_MODES)}
            unmatchedModes={options(UNMATCHED_MODES)}
            checks={RULE_CHECKS.map((value) => ({ value, label: CHECK_LABELS[value] }))}
          />
        </div>
      )}

      <div className="rf-panel space-y-3 p-4">
        <h2 className="text-lg font-semibold uppercase tracking-wider text-accent">History ({total})</h2>
        {history.items.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs uppercase tracking-wider text-muted">
                <tr>
                  <th className="px-2 py-2">Version</th>
                  <th className="px-2 py-2">Saved</th>
                  <th className="px-2 py-2">By</th>
                  <th className="px-2 py-2">Note</th>
                  <th className="px-2 py-2">Loosened</th>
                </tr>
              </thead>
              <tbody>
                {history.items.map((version) => (
                  <tr key={version.id} className="border-t border-neutral-900 align-top">
                    <td className="px-2 py-2">
                      <Link href={`${PATH}?projectId=${encodeURIComponent(project.id)}&version=${version.number}`} className="hover:text-accent">
                        Version {version.number}
                      </Link>
                    </td>
                    <td className="px-2 py-2 text-xs">{formatTimestamp(version.createdAt)}</td>
                    <td className="px-2 py-2 text-xs">{names.get(version.author) ?? version.author}</td>
                    <td className="px-2 py-2 text-xs">{version.note}</td>
                    <td className="px-2 py-2 text-xs">{version.loosened.join(" ") || "No"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-sm text-muted">No saved versions yet.</p>
        )}
        <ListPager path={PATH} params={params} page={history} />
      </div>
    </section>
  );
}
