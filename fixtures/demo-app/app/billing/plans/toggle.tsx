'use client';
import { useState } from 'react';

const MONTHLY = { Team: 8, Business: 16 };

export function PlanToggle() {
  const [annual, setAnnual] = useState(false);
  return (
    <>
      <label><input type="checkbox" checked={annual} onChange={(e) => setAnnual(e.target.checked)} /> Bill annually</label>
      <table>
        <thead><tr><th>Plan</th><th>Price per member</th></tr></thead>
        <tbody>
          {Object.entries(MONTHLY).map(([name, m]) => (
            <tr key={name}><td>{name}</td><td data-testid={`price-${name.toLowerCase()}`}>
              {annual ? `$${m * 12} per year` : `$${m} per month`}</td></tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
