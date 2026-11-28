import { currentUser } from '@/lib/session';
import { nextId, store } from '@/lib/store';

// PLANTED BUG back_refresh: answers the POST with the confirmation page (200) instead of
// redirecting, so a reload or Back-then-Forward re-posts and files a duplicate request.
export async function POST(req: Request) {
  const u = await currentUser();
  if (!u) return Response.redirect(new URL('/login', req.url), 303);
  const form = await req.formData();
  const subject = String(form.get('subject') ?? '').slice(0, 200);
  const r = { id: nextId('sup'), userId: u.id, subject, at: new Date().toISOString() };
  store().supportRequests.push(r);
  const n = store().supportRequests.filter((x) => x.userId === u.id).length;
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Request received</title></head>
<body><main><h1>Request received</h1><p data-testid="support-confirmation">Request ${esc(r.id)} received: ${esc(subject)}.
You have ${n} open request${n === 1 ? '' : 's'}.</p><p><a href="/support">Back to support</a></p></main></body></html>`,
  { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
}
