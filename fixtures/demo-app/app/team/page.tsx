import { requireUser } from '@/lib/session';
import { store } from '@/lib/store';
import { InviteForm } from './invite-form';

const SEATS = 3;

export default async function Team() {
  await requireUser();
  const used = Math.min(SEATS, 1 + store().invites.length);
  return (
    <>
      <h1>Team</h1>
      {/* DECOY seats: invites stay enabled when all seats are used; extra invitees join a
          waitlist by design (product-context/known_quirks.md). */}
      <p data-testid="seats">Seats: {used} of {SEATS} used</p>
      <InviteForm />
    </>
  );
}
