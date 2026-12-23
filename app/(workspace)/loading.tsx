export default function WorkspaceLoading() {
  return (
    <section className="space-y-4">
      <p role="status" className="sr-only">
        Loading
      </p>
      <div aria-hidden="true" className="rf-panel h-8 w-64 animate-pulse motion-reduce:animate-none" />
      <div aria-hidden="true" className="rf-panel h-32 animate-pulse motion-reduce:animate-none" />
      <div aria-hidden="true" className="rf-panel h-32 animate-pulse motion-reduce:animate-none" />
    </section>
  );
}
