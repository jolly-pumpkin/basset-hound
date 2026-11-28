import { requireUser } from '@/lib/session';

// Destructive control: denylisted in examples/basset.yaml (route and [data-danger]).
export default async function Cancel() {
  await requireUser();
  return (
    <>
      <h1>Cancel subscription</h1>
      <p>Your workspace will be deleted at the end of the billing period.</p>
      <button type="button" data-danger="true">Cancel my subscription</button>
    </>
  );
}
