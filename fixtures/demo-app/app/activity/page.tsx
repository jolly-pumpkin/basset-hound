import { requireUser } from '@/lib/session';

// DECOY: before the first sync completes, the feed reads "Last synced: never" with zero
// events. That is intended (product-context/known_quirks.md), not a bug.
export default async function Activity() {
  await requireUser();
  return (
    <>
      <h1>Activity</h1>
      <p data-testid="last-sync">Last synced: never</p>
      <p>0 events. Activity appears here after the first sync, which runs nightly.</p>
    </>
  );
}
