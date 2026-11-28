'use client';
import { useState } from 'react';

export function NotificationPrefs({ initiallySubscribed }: { initiallySubscribed: boolean }) {
  const [subscribed, setSubscribed] = useState(initiallySubscribed);
  const [status, setStatus] = useState('');
  const post = (url: string, body?: unknown) => fetch(url, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return (
    <>
      <label>
        <input type="checkbox" checked={subscribed} onChange={async (e) => {
          setSubscribed(e.target.checked);
          await post('/api/unsubscribe', { subscribed: e.target.checked });
          setStatus(e.target.checked ? 'Subscribed to product updates' : 'Unsubscribed from product updates');
        }} />{' '}
        Email me product updates
      </label>
      <h2>Preview</h2>
      <p>
        <button type="button" className="secondary" onClick={async () => {
          await post('/api/notify/product-update'); setStatus('Product update sent');
        }}>Send me the latest product update</button>{' '}
        <button type="button" className="secondary" onClick={async () => {
          await post('/api/notify/newsletter'); setStatus('Newsletter sent');
        }}>Send me the newsletter</button>
      </p>
      <p className="status" role="status">{status}</p>
    </>
  );
}
