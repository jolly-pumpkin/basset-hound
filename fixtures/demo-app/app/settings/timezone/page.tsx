import { requireUser } from '@/lib/session';
import { TimezoneForm } from './form';

export default async function Timezone() {
  await requireUser();
  return (<><h1>Time zone</h1><TimezoneForm /></>);
}
