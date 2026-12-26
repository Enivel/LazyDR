import type { Metadata } from "next";
import "./globals.css";

const FAVICON_DATA_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' fill='none'%3E%3Cpolygon points='16,3 27.5,9.6 16,16.2 4.5,9.6' fill='%23E4F7FF'/%3E%3Cpolygon points='4.5,9.6 16,16.2 16,29 4.5,22.4' fill='%234DC4FF'/%3E%3Cpolygon points='27.5,9.6 16,16.2 16,29 27.5,22.4' fill='%2395DCFF'/%3E%3Cpath d='M16 3L27.5 9.6V22.4L16 29L4.5 22.4V9.6L16 3Z' stroke='%230B2545' stroke-opacity='0.18' stroke-width='1'/%3E%3C/svg%3E";

export const metadata: Metadata = {
  title: "LazyDR · 外链工作台",
  description: "LazyDR 全自动外链构建与 DR 维护工作台：项目管理、自动发链、外链库与上线核验。",
  icons: {
    icon: FAVICON_DATA_URI,
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" className="h-full antialiased">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Geist+Mono:wght@400;500;600&family=Manrope:wght@400;500;600;700&display=swap"
          rel="stylesheet"
        />
      </head>
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
