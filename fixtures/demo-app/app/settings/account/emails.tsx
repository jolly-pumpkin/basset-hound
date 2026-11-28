'use client';
import { useState } from 'react';

export function AccountEmails() {
  const [status, setStatus] = useState('');
  const send = async (template: string, label: string) => {
    const r = await fetch(`/api/notify/${template}`, { method: 'POST' });
    setStatus(r.ok ? `${label} sent` : 'Could not send');
  };
  return (
    <>
      <p><button type="button" onClick={() => send('welcome', 'Welcome email')}>Resend welcome email</button></p>
      <p><button type="button" onClick={() => send('login-alert', 'Sign-in alert')}>Send a test sign-in alert</button></p>
      <p><button type="button" onClick={() => send('data-export', 'Data export')}>Send me a data export</button></p>
      <p className="status" role="status">{status}</p>
    </>
  );
}
