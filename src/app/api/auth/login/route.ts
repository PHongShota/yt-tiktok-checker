import { NextResponse } from "next/server";
import { AUTH_COOKIE_NAME, computeAuthToken, getAppPassword } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const configuredPassword = getAppPassword();
  if (!configuredPassword) {
    return NextResponse.json({ ok: true });
  }

  let body: { password?: string };
  try {
    body = (await req.json()) as { password?: string };
  } catch {
    return NextResponse.json({ error: "Dữ liệu không hợp lệ." }, { status: 400 });
  }

  const submitted = String(body.password ?? "").trim();
  if (!submitted || submitted !== configuredPassword) {
    return NextResponse.json({ error: "Mật khẩu không đúng." }, { status: 401 });
  }

  const token = await computeAuthToken(configuredPassword);
  const res = NextResponse.json({ ok: true });
  res.cookies.set(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production" && Boolean(process.env.RENDER),
    path: "/",
    maxAge: 60 * 60 * 24 * 30, // Nhớ đăng nhập 30 ngày
  });
  return res;
}
