'use client';
import { useEffect, useState } from 'react';

// Shows "Saved" based on the server's answer; the planted bug is server-side (it never persists).
export function DisplayNameForm() {
  const [value, setValue] = useState('');
  const [status, setStatus] = useState('');
  useEffect(() => {
    fetch('/api/settings/display-name').then((r) => r.json()).then((d) => setValue(d.displayName));
  }, []);
  return (
    <form data-testid="display-name-form" onSubmit={async (e) => {
      e.preventDefault();
      setStatus('Saving...');
      const r = await fetch('/api/settings/display-name', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: value }) });
      setStatus(r.ok ? 'Saved' : 'Could not save');
    }}>
      <label htmlFor="display-name">Display name</label>
      <input id="display-name" value={value} onChange={(e) => setValue(e.target.value)} />
      <p><button type="submit">Save</button></p>
      <p className="status" role="status">{status}</p>
    </form>
  );
}
