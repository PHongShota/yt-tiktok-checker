import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "YT → TikTok Reup Checker | Local Content Radar",
  description:
    "Kiểm tra video YouTube đã bị reup/cắt Part trên TikTok hay chưa với 4 lớp từ khóa AI và bộ lọc Đèn Giao Thông kiểm duyệt.",
};

const EXTENSION_ERROR_GUARD_SCRIPT = `
(function() {
  function isExtensionError(filename, stack) {
    var f = String(filename || "");
    var s = String(stack || "");
    return (
      f.indexOf("chrome-extension://") === 0 ||
      f.indexOf("moz-extension://") === 0 ||
      f.indexOf("safari-extension://") === 0 ||
      s.indexOf("chrome-extension://") !== -1 ||
      s.indexOf("moz-extension://") !== -1
    );
  }
  window.addEventListener("error", function(e) {
    if (isExtensionError(e.filename, e.error && e.error.stack)) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
  }, true);
  window.addEventListener("unhandledrejection", function(e) {
    var reason = e.reason;
    var stack = reason && typeof reason === "object" ? reason.stack : String(reason || "");
    if (isExtensionError("", stack)) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
  }, true);
})();
`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="vi" className="dark">
      <head>
        <script dangerouslySetInnerHTML={{ __html: EXTENSION_ERROR_GUARD_SCRIPT }} />
      </head>
      <body className="min-h-screen bg-zinc-950 text-zinc-100 selection:bg-emerald-500/30 selection:text-emerald-200">
        {children}
      </body>
    </html>
  );
}
