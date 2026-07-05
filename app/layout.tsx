import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "競合会社リサーチ改善提案",
  description: "求人・価格・口コミから改善提案を作るMVP",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ja">
      <body>{children}</body>
    </html>
  );
}
