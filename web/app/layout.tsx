import "./style.css";
import type { ReactNode } from "react";
export const metadata = { title: "Staff Device Bridge" };
export default function Layout({ children }: { children: ReactNode }) {
    return (
        <html lang="zh-CN">
            <body>{children}</body>
        </html>
    );
}
