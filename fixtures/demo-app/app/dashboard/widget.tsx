'use client';
import { useEffect, useState } from 'react';

// PLANTED BUG console_error: the widget reads a field from an undefined response and throws.
export function UsageWidget() {
  const [msg, setMsg] = useState('Loading usage...');
  useEffect(() => {
    const payload = undefined as unknown as { usage: { seats: number } } | undefined;
    try {
      setMsg(`${payload!.usage.seats} seats in use`);
    } catch (err) {
      console.error('UsageWidget failed to render:', err);
      setMsg('Usage unavailable');
      setTimeout(() => { throw new TypeError("Cannot read properties of undefined (reading 'usage')"); }, 0);
    }
  }, []);
  return <section className="card" aria-label="Usage"><h2>Usage</h2><p>{msg}</p></section>;
}
