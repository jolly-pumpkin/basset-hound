'use client';
import { useEffect, useState } from 'react';

const ZONES = ['UTC', 'America/New_York', 'Europe/Paris', 'Asia/Tokyo'];

// PLANTED BUG slow_network: if the save takes over 2 s, the form gives up waiting, shows
// "Saved" and keeps displaying the old value it loaded at start.
export function TimezoneForm() {
  const [current, setCurrent] = useState('UTC');
  const [choice, setChoice] = useState('UTC');
  const [status, setStatus] = useState('');
  useEffect(() => {
    fetch('/api/settings/timezone').then((r) => r.json()).then((d) => { setCurrent(d.timezone); setChoice(d.timezone); });
  }, []);
  return (
    <form onSubmit={async (e) => {
      e.preventDefault();
      setStatus('Saving...');
      const save = fetch('/api/settings/timezone', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timezone: choice }) }).then((r) => r.json() as Promise<{ timezone: string }>);
      const timeout = new Promise<null>((r) => setTimeout(() => r(null), 2000));
      const result = await Promise.race([save, timeout]);
      if (result) setCurrent(result.timezone);
      setStatus('Saved');
    }}>
      <p>Current time zone: <strong data-testid="current-timezone">{current}</strong></p>
      <label htmlFor="tz">Time zone</label>
      <select id="tz" value={choice} onChange={(e) => setChoice(e.target.value)}>
        {ZONES.map((z) => <option key={z} value={z}>{z}</option>)}
      </select>
      <p><button type="submit">Save time zone</button></p>
      <p className="status" role="status">{status}</p>
    </form>
  );
}
