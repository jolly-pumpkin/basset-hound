import { requireUser } from '@/lib/session';
import { AddonButton } from './addon';

export default async function Billing() {
  await requireUser();
  return (
    <>
      <h1>Billing</h1>
      <p>Plan: Team, billed monthly. This is a sandbox: no payment is ever taken.</p>
      <p><a href="/billing/plans">Compare plans</a></p>
      <h2>Add-ons</h2>
      <AddonButton />
      <h2>Danger zone</h2>
      <p><a href="/billing/cancel" data-danger="true">Cancel subscription</a></p>
    </>
  );
}
