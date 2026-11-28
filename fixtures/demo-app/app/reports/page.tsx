import { requireUser } from '@/lib/session';

// PLANTED BUG a11y_violation: an informative image with no alt text and an icon-only button
// with no accessible name (axe: image-alt and button-name, both critical).
export default async function Reports() {
  await requireUser();
  return (
    <>
      <h1>Reports</h1>
      <img src="/chart.svg" width={320} height={160} />
      <p>Weekly active members, last 8 weeks.</p>
      <button type="button" className="secondary"><svg width="16" height="16" aria-hidden="true"><path d="M2 8h12M8 2v12" stroke="currentColor" /></svg></button>
    </>
  );
}
