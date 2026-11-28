import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "BTC Paper Trading",
  description: "პირადი AI paper-trading ექსპერიმენტი (ვირტუალური ფული).",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#0e1116" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ka">
      <body>
        <main>{children}</main>
      </body>
    </html>
  );
}
