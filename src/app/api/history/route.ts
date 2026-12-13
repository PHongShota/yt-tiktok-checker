import { NextResponse } from "next/server";
import {
  clearAllHistory,
  deleteHistoryItem,
  getCachedCheck,
  getExistingVideoMap,
  getHistoryStats,
  listHistory,
} from "@/lib/db";
import type { OverallStatus, TrafficLightLevel } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);

    // 1. Lấy chi tiết 1 video từ cache SQLite
    const videoId = searchParams.get("videoId");
    if (videoId) {
      const detail = getCachedCheck(videoId.trim());
      if (!detail) {
        return NextResponse.json({ error: "Không tìm thấy video trong lịch sử." }, { status: 404 });
      }
      return NextResponse.json({ result: { ...detail, fromCache: true } });
    }

    // 2. Kiểm tra nhanh danh sách videoId nào đã từng quét (báo trùng ngay khi dán)
    const checkIds = searchParams.get("checkIds");
    if (checkIds) {
      const ids = checkIds
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const existing = getExistingVideoMap(ids);
      return NextResponse.json({ existing });
    }

    // 3. Liệt kê lịch sử kèm bộ lọc và thống kê
    const query = searchParams.get("q") ?? "";
    const status = (searchParams.get("status") ?? "ALL") as OverallStatus | "ALL";
    const trafficLight = (searchParams.get("trafficLight") ?? "ALL") as TrafficLightLevel | "ALL";

    const items = listHistory({ query, status, trafficLight, limit: 200 });
    const stats = getHistoryStats();
    return NextResponse.json({ items, stats });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Lỗi đọc lịch sử SQLite.";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const all = searchParams.get("all");
    const videoId = searchParams.get("videoId");

    if (all === "true") {
      clearAllHistory();
      return NextResponse.json({ ok: true });
    }

    if (videoId) {
      deleteHistoryItem(videoId.trim());
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: "Thiếu tham số videoId hoặc all=true." }, { status: 400 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Lỗi xóa lịch sử.";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
