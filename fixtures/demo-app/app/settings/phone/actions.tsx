'use client';
import { useState } from 'react';

export function PhoneActions() {
  const [status, setStatus] = useState('');
  const send = async (template: string, label: string) => {
    const r = await fetch(`/api/sms/${template}`, { method: 'POST' });
    setStatus(r.ok ? `${label} sent` : 'Could not send');
  };
  return (
    <>
      <p><button type="button" onClick={() => send('verify', 'Verification code')}>Verify this number</button></p>
      <p><button type="button" className="secondary" onClick={() => send('login-code', 'Login code')}>Text me a login code</button></p>
      <p className="status" role="status">{status}</p>
    </>
  );
}
