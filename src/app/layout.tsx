import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { PwaRegistration } from "@/components/pwa-registration";
import "./globals.css";

export const metadata: Metadata = {
  title: "Tàng Thư Các",
  description: "Không gian đọc và dịch truyện huyền huyễn cá nhân.",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Tàng Thư Các",
  },
};

export const viewport: Viewport = {
  themeColor: "#000000",
  colorScheme: "dark",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="vi" className="h-full">
      <body className="min-h-full"><PwaRegistration />{children}</body>
    </html>
  );
}
