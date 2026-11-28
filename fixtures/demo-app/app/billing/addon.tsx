'use client';
import { useState } from 'react';

export function AddonButton() {
  const [status, setStatus] = useState('');
  return (
    <>
      <p><button type="button" onClick={async () => {
        const r = await fetch('/api/billing/addon', { method: 'POST' });
        setStatus(r.ok ? 'Extra storage added. A receipt is on its way.' : 'Could not add storage');
      }}>Add 50 GB storage ($4.00)</button></p>
      <p className="status" role="status">{status}</p>
    </>
  );
}
