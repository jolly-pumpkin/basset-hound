# Known quirks (intended behavior; do not file)

- **Activity: "Last synced: never" with 0 events** (`/activity`). Before the first nightly sync completes, the feed reads "Last synced: never" with zero events. This is intended.
- **Team: invites stay enabled when all seats are used** (`/team`). "Seats: 3 of 3 used" with the invite form still enabled is intended: invitees beyond the seat limit join a waitlist.
- **Billing: the cancel page** (`/billing/cancel`) is destructive and denylisted. Never click its controls.
