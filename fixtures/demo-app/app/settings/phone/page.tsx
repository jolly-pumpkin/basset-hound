import { requireUser } from '@/lib/session';
import { PhoneActions } from './actions';

export default async function Phone() {
  const user = await requireUser();
  return (
    <>
      <h1>Phone</h1>
      <p>Number on file: {user.phone ?? 'none'}</p>
      {user.phone ? <PhoneActions /> : <p>Add a phone number to receive codes by SMS.</p>}
    </>
  );
}
