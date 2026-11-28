'use client';
import { useEffect, useState } from 'react';

// PLANTED BUG two_tabs (with app/api/settings/address): the form saves every field it loaded,
// with no version check, so a save from a second tab silently overwrites the first tab's change.
export function AddressForm() {
  const [street, setStreet] = useState('');
  const [city, setCity] = useState('');
  const [status, setStatus] = useState('');
  useEffect(() => {
    fetch('/api/settings/address').then((r) => r.json()).then((d) => { setStreet(d.street); setCity(d.city); });
  }, []);
  return (
    <form onSubmit={async (e) => {
      e.preventDefault();
      const r = await fetch('/api/settings/address', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ street, city }) });
      setStatus(r.ok ? 'Address saved' : 'Could not save');
    }}>
      <label htmlFor="street">Street</label>
      <input id="street" name="street" value={street} onChange={(e) => setStreet(e.target.value)} />
      <label htmlFor="city">City</label>
      <input id="city" name="city" value={city} onChange={(e) => setCity(e.target.value)} />
      <p><button type="submit">Save address</button></p>
      <p className="status" role="status">{status}</p>
    </form>
  );
}
