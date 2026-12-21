import { PendingSubmitButton } from "@/components/pending-submit-button";

/** "Check the queue now". The action checks authorization itself; the button is only shown to those allowed. */
export function CheckQueueButton({ projectId, action }: { projectId: string; action: (formData: FormData) => Promise<void> }) {
  return (
    <form action={action}>
      <input type="hidden" name="projectId" value={projectId} />
      <PendingSubmitButton className="rf-button-secondary" pendingLabel="Checking…">
        Check the queue now
      </PendingSubmitButton>
    </form>
  );
}
