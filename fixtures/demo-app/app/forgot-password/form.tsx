'use client';
import { useState } from 'react';

export function ForgotForm() {
  const [sent, setSent] = useState(false);
  return (
    <form onSubmit={async (e) => {
      e.preventDefault();
      const email = new FormData(e.currentTarget).get('email');
      await fetch('/api/forgot-password', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email }) });
      setSent(true);
    }}>
      <label htmlFor="email">Email</label>
      <input id="email" name="email" type="email" required />
      <p><button type="submit">Send reset link</button></p>
      <p className="status" role="status">{sent ? 'If that email has an account, a reset link is on its way.' : ''}</p>
    </form>
  );
}
