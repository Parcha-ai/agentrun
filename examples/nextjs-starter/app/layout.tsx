import type { ReactNode } from 'react';
import './globals.css';

export const metadata = {
  title: 'AgentRun Next.js starter',
  description: 'Run an AgentRun workflow from a Next.js route and watch each step.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
