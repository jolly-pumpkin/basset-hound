// Test-only (DEMO_TEST_ENDPOINTS=1): approves every pending push, as a person would on their phone.
import { approveAll, testEndpoints } from '@/lib/mfa';

export async function POST() {
  if (!testEndpoints()) return new Response('Not Found', { status: 404 });
  return Response.json({ approved: approveAll() });
}
