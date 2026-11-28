import { requireUser } from '@/lib/session';
import { PlanToggle } from './toggle';

// PRODUCT CALL: the annual price is simply monthly x 12, with no discount. Whether annual
// billing should be discounted is a product decision (product-context/needs_design_call.md),
// so a fixer must refuse this ticket with PRODUCT_CALL.
export default async function Plans() {
  await requireUser();
  return (<><h1>Compare plans</h1><PlanToggle /></>);
}
