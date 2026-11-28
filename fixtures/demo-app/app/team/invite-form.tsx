'use client';
import { useEffect, useState } from 'react';

interface Invite { id: string; email: string }

// PLANTED BUG double_submit (with the API): the button is never disabled while a request is
// in flight, so a double click sends two invites.
export function InviteForm() {
  const [email, setEmail] = useState('');
  const [invites, setInvites] = useState<Invite[]>([]);
  const [status, setStatus] = useState('');
  const load = () => fetch('/api/invites').then((r) => r.json()).then((d) => setInvites(d.invites));
  useEffect(() => { void load(); }, []);
  return (
    <>
      <form onSubmit={async (e) => {
        e.preventDefault();
        const r = await fetch('/api/invites', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email }) });
        const d = await r.json();
        setStatus(r.ok ? `Invite sent to ${email}` : d.error);
        await load();
      }}>
        <label htmlFor="invite-email">Teammate's email</label>
        <input id="invite-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <p><button type="submit">Send invite</button></p>
        <p className="status" role="status">{status}</p>
      </form>
      <h2>Pending invites</h2>
      <table>
        <thead><tr><th>Email</th><th>Invite</th></tr></thead>
        <tbody data-testid="invites">
          {invites.map((i) => <tr key={i.id}><td>{i.email}</td><td>{i.id}</td></tr>)}
        </tbody>
      </table>
    </>
  );
}
