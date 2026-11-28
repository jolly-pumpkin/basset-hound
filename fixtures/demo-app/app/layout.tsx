import type { ReactNode } from 'react';
import './globals.css';

export const metadata = { title: 'Demo', description: 'Basset hound demo app with planted bugs' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header>
          <strong><a href="/">Demo</a></strong>
          <nav aria-label="Main">
            <a href="/dashboard">Dashboard</a>
            <a href="/team">Team</a>
            <a href="/settings">Settings</a>
            <a href="/reports">Reports</a>
            <a href="/pricing">Pricing</a>
            <a href="/billing">Billing</a>
            <a href="/activity">Activity</a>
            <a href="/support">Support</a>
            <a href="/help">Help</a>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
