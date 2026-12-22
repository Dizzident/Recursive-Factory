/**
 * The filter form of a list screen. It is a GET form, so the view is in the URL and a link keeps it; submitting it
 * starts again at the first page (the cursor is not a field).
 */
export type FilterOption = string | { value: string; label: string };

export interface FilterSelect {
  /** Parameter name without the list's prefix. */
  name: string;
  label: string;
  options: readonly FilterOption[];
}

export type RawParams = Record<string, string | string[] | undefined>;

/** Messages and dialogs of the last request, which a filter or page link does not carry over. */
export const TRANSIENT_PARAMS = ["toast", "error", "saved", "decision", "decisionError", "modal"];

export function ListFilters({
  action,
  params,
  selects,
  prefix = "",
  hidden = {}
}: {
  action: string | ((formData: FormData) => Promise<void>);
  params: RawParams;
  selects: FilterSelect[];
  prefix?: string;
  hidden?: Record<string, string>;
}) {
  const value = (name: string) => {
    const found = params[`${prefix}${name}`];
    return typeof found === "string" ? found : "";
  };
  const own = new Set([...selects.map((select) => select.name), "from", "to", "q", "cursor"].map((name) => `${prefix}${name}`));
  // Everything else in the URL (another list's filters, the tab) stays. A server action gets only `hidden`.
  const kept =
    typeof action === "string"
      ? Object.entries(params).filter((entry): entry is [string, string] => typeof entry[1] === "string" && !own.has(entry[0]) && !(entry[0] in hidden) && !TRANSIENT_PARAMS.includes(entry[0]))
      : [];
  return (
    <form action={action} {...(typeof action === "string" ? { method: "get" } : {})} className="mb-4 flex flex-wrap items-end gap-3 text-xs uppercase tracking-wider text-accent">
      {[...Object.entries(hidden), ...kept].map(([name, entry]) => (
        <input key={name} type="hidden" name={name} value={entry} />
      ))}
      {selects.map((select) => (
        <label key={select.name}>
          {select.label}
          <select name={`${prefix}${select.name}`} defaultValue={value(select.name) || "all"} className="rf-input mt-1">
            <option value="all">All</option>
            {select.options.map((option) => {
              const entry = typeof option === "string" ? { value: option, label: option.replace(/_/g, " ") } : option;
              return (
                <option key={entry.value} value={entry.value}>
                  {entry.label}
                </option>
              );
            })}
          </select>
        </label>
      ))}
      <label>
        From
        <input type="date" name={`${prefix}from`} defaultValue={value("from")} className="rf-input mt-1" />
      </label>
      <label>
        To
        <input type="date" name={`${prefix}to`} defaultValue={value("to")} className="rf-input mt-1" />
      </label>
      <label>
        Search
        <input type="search" name={`${prefix}q`} defaultValue={value("q")} maxLength={100} className="rf-input mt-1" />
      </label>
      <button type="submit" className="rf-button-secondary">
        Apply Filters
      </button>
    </form>
  );
}
