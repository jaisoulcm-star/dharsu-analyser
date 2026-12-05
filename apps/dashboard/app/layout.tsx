import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Adoption AI — Autonomous SRE",
  description: "Observe. Investigate. Decide. Heal. Verify."
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
