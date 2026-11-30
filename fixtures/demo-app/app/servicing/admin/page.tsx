import { notFound } from 'next/navigation';
import { adminUsersOn, generatedRows, publicRow, reloadOnly } from '@/lib/generated';
import { requireUser } from '@/lib/session';
import { Generator } from './generator';

export const dynamic = 'force-dynamic';

// Servicing admin (DEMO_ADMIN_USERS=1, admins only): the test account generator.
export default async function ServicingAdmin({ searchParams }: { searchParams: Promise<{ variant?: string }> }) {
  if (!adminUsersOn()) notFound();
  const user = await requireUser();
  if (user.role !== 'admin') notFound();
  const { variant } = await searchParams;
  const live = !(reloadOnly() || variant === 'reload');
  return (
    <>
      <h1>Servicing admin</h1>
      <Generator initial={generatedRows().map(publicRow)} live={live} />
    </>
  );
}
