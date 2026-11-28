import { requireUser } from '@/lib/session';
import { AccountEmails } from './emails';

export default async function Account() {
  await requireUser();
  return (<><h1>Account emails</h1><AccountEmails /></>);
}
