import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: "Episode Reviewer",
  description: "AI first-pass review notes for microdrama episodes.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div className="shell">
          <header className="top">
            <Link href="/" className="brand">Episode Reviewer</Link>
            <small>AI first pass for microdrama episodes</small>
          </header>
          {children}
        </div>
      </body>
    </html>
  );
}
