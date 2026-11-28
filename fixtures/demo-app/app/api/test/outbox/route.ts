// Test-only endpoints, enabled with DEMO_TEST_ENDPOINTS=1 (the demo's Playwright suite sets it).
import { resetStore, store } from '@/lib/store';

const enabled = () => process.env.DEMO_TEST_ENDPOINTS === '1';

export async function GET(req: Request) {
  if (!enabled()) return new Response('Not Found', { status: 404 });
  const to = new URL(req.url).searchParams.get('to');
  const s = store();
  return Response.json({ messages: to ? s.outbox.filter((m) => m.to === to) : s.outbox, invites: s.invites,
    supportRequests: s.supportRequests });
}

export async function DELETE() {
  if (!enabled()) return new Response('Not Found', { status: 404 });
  resetStore();
  return Response.json({ ok: true });
}
