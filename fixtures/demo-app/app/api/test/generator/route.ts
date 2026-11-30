// Test-only (DEMO_TEST_ENDPOINTS=1): the test account generator's populate delay and reload-only
// variant, its rows (with whether each can sign in), and a reset.
import { configureGenerator, generatedRows, publicRow, reloadOnly, resetGenerator } from '@/lib/generated';
import { testEndpoints } from '@/lib/mfa';

const off = () => Response.json({ error: 'not found' }, { status: 404 });

export async function GET() {
  if (!testEndpoints()) return off();
  return Response.json({ reload_only: reloadOnly(), accounts: generatedRows().map(publicRow) });
}

export async function POST(req: Request) {
  if (!testEndpoints()) return off();
  configureGenerator((await req.json()) as { delay_ms?: number | null; reload_only?: boolean | null });
  return Response.json({ ok: true });
}

export async function DELETE() {
  if (!testEndpoints()) return off();
  resetGenerator();
  return Response.json({ ok: true });
}
