'use client';
import { useState } from 'react';

export function BioForm() {
  const [bio, setBio] = useState('');
  const [status, setStatus] = useState('');
  return (
    <form onSubmit={async (e) => {
      e.preventDefault();
      setStatus('Saving...');
      const r = await fetch('/api/profile/bio', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bio }) });
      setStatus(r.ok ? 'Saved' : 'Something went wrong. Please try again.');
    }}>
      <label htmlFor="bio">Bio</label>
      <textarea id="bio" rows={4} cols={40} value={bio} onChange={(e) => setBio(e.target.value)} />
      <p><button type="submit">Save bio</button></p>
      <p className="status" role="status">{status}</p>
    </form>
  );
}
