import { requireUser } from '@/lib/session';
import { DisplayNameForm } from './display-name-form';

export default async function Settings() {
  await requireUser();
  return (
    <>
      <h1>Settings</h1>
      <ul>
        <li><a href="/settings/profile">Profile</a></li>
        <li><a href="/settings/timezone">Time zone</a></li>
        <li><a href="/settings/notifications">Notifications</a></li>
        <li><a href="/settings/account">Account emails</a></li>
        <li><a href="/settings/phone">Phone</a></li>
        <li><a href="/settings/address">Billing address</a></li>
      </ul>
      <h2>Display name</h2>
      <DisplayNameForm />
    </>
  );
}
