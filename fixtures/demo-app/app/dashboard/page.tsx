import { requireUser } from '@/lib/session';
import { UsageWidget } from './widget';

export default async function Dashboard() {
  const user = await requireUser();
  return (
    <>
      <h1>Dashboard</h1>
      <p>Hello {user.firstName}. Here is how your team is doing this week.</p>
      <UsageWidget />
    </>
  );
}
