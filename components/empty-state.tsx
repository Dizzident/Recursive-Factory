export function EmptyState({ title, description }: { title: string; description: string }) {
  return (
    <div className="border border-dashed border-accent bg-black p-4 text-sm">
      <p className="font-semibold uppercase tracking-wider text-accent">{title}</p>
      <p className="mt-1 text-muted">{description}</p>
    </div>
  );
}
