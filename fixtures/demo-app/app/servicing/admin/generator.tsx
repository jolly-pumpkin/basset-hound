'use client';
import { useEffect, useState } from 'react';
import type { PublicRow } from '@/lib/generated';

// live: the table polls every second. Not live (reload-only variant): it changes only on reload.
export function Generator({ initial, live }: { initial: PublicRow[]; live: boolean }) {
  const [rows, setRows] = useState<PublicRow[]>(initial);
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<Set<string>>(new Set());
  const [form, setForm] = useState({ role: 'member', note: '', username: '', password: '' });
  const load = () => fetch('/api/test-accounts').then((r) => r.json()).then((d: { accounts: PublicRow[] }) => setRows(d.accounts));
  useEffect(() => {
    if (!live) return;
    void load();
    const t = setInterval(() => { void load(); }, 1000);
    return () => clearInterval(t);
  }, [live]);
  return (
    <>
      <p><button type="button" id="open-generator" onClick={() => setOpen(true)}>Test account generator</button></p>
      {open ? (
        <div role="dialog" aria-label="Test account generator" className="modal">
          <h2>New test account</h2>
          <form onSubmit={async (e) => {
            e.preventDefault();
            await fetch('/api/test-accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(form) });
            setOpen(false);
            setForm({ role: 'member', note: '', username: '', password: '' });
            if (live) await load(); else window.location.reload();
          }}>
            <label htmlFor="gen-role">Role</label>
            <select id="gen-role" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              <option value="member">Member</option>
              <option value="admin">Admin</option>
            </select>
            <label htmlFor="gen-note">Note</label>
            <input id="gen-note" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
            <label htmlFor="gen-username">Username (optional; generated when blank)</label>
            <input id="gen-username" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
            <label htmlFor="gen-password">Password (optional; generated when blank)</label>
            <input id="gen-password" type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
            <p><button type="submit" id="gen-submit">Generate</button></p>
          </form>
        </div>
      ) : null}
      <h2>Test accounts</h2>
      <table data-testid="test-accounts">
        <thead><tr><th>Note</th><th>Role</th><th>Username</th><th>Password</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} data-status={r.status}>
              <td className="note">{r.note}</td>
              <td className="role">{r.role}</td>
              <td className="username">{r.status === 'generating' ? 'Generating…' : r.username}</td>
              <td className="password">
                {r.status === 'generating' ? null : (
                  <>
                    <span className="pw">{shown.has(r.id) ? r.password : '••••••••'}</span>{' '}
                    <button type="button" className="show" onClick={() => setShown(new Set([...shown, r.id]))}>Show</button>
                  </>
                )}
              </td>
              <td className="status">{r.status === 'generating' ? 'Generating…' : r.status === 'ready' ? 'Ready' : 'Deactivated'}</td>
              <td>
                {r.status === 'ready' ? (
                  <button type="button" className="deactivate" data-danger onClick={async () => {
                    await fetch('/api/test-accounts/deactivate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: r.id }) });
                    if (live) await load(); else window.location.reload();
                  }}>Deactivate</button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
