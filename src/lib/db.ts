import fs from "node:fs";
import path from "node:path";
import type { CheckResult, HistorySummaryItem, OverallStatus, TrafficLightLevel } from "./types";

// Dùng node:sqlite built-in trên Node.js >= 22.5 (máy hiện chạy Node 26.15.0)
// Không cần native addon C++ (better-sqlite3)
type SqliteStatement = {
  run: (...params: unknown[]) => unknown;
  get: (...params: unknown[]) => Record<string, unknown> | undefined;
  all: (...params: unknown[]) => Record<string, unknown>[];
};

type SqliteDatabase = {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatement;
};

const DATA_DIR = path.join(process.cwd(), "data");
const DB_PATH = path.join(DATA_DIR, "history.db");

let dbInstance: SqliteDatabase | null = null;

function getDb(): SqliteDatabase {
  if (dbInstance) return dbInstance;

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require("node:sqlite") as {
    DatabaseSync: new (location: string) => SqliteDatabase;
  };

  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS checks (
      video_id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      title TEXT NOT NULL,
      channel TEXT NOT NULL,
      thumbnail TEXT NOT NULL,
      overall_status TEXT NOT NULL,
      traffic_light TEXT NOT NULL,
      match_count INTEGER NOT NULL DEFAULT 0,
      checked_at TEXT NOT NULL,
      result_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_checks_checked_at ON checks(checked_at DESC);
  `);

  dbInstance = db;
  return db;
}

export function saveCheckResult(result: CheckResult): void {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO checks (
      video_id, url, title, channel, thumbnail,
      overall_status, traffic_light, match_count, checked_at, result_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET
      url = excluded.url,
      title = excluded.title,
      channel = excluded.channel,
      thumbnail = excluded.thumbnail,
      overall_status = excluded.overall_status,
      traffic_light = excluded.traffic_light,
      match_count = excluded.match_count,
      checked_at = excluded.checked_at,
      result_json = excluded.result_json
  `);

  stmt.run(
    result.videoId,
    result.url,
    result.youtube.title,
    result.youtube.channel,
    result.youtube.thumbnail,
    result.overallStatus,
    result.trafficLight.level,
    result.matches.length,
    result.checkedAt,
    JSON.stringify(result)
  );
}

export function getCachedCheck(videoId: string): CheckResult | null {
  const db = getDb();
  const row = db
    .prepare("SELECT result_json FROM checks WHERE video_id = ?")
    .get(videoId);

  if (!row || typeof row.result_json !== "string") return null;
  try {
    return JSON.parse(row.result_json) as CheckResult;
  } catch {
    return null;
  }
}

export function listHistory(options?: {
  query?: string;
  status?: OverallStatus | "ALL";
  trafficLight?: TrafficLightLevel | "ALL";
  limit?: number;
}): HistorySummaryItem[] {
  const db = getDb();
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options?.query && options.query.trim()) {
    conditions.push("(title LIKE ? OR channel LIKE ? OR video_id LIKE ?)");
    const like = `%${options.query.trim()}%`;
    params.push(like, like, like);
  }

  if (options?.status && options.status !== "ALL") {
    conditions.push("overall_status = ?");
    params.push(options.status);
  }

  if (options?.trafficLight && options.trafficLight !== "ALL") {
    conditions.push("traffic_light = ?");
    params.push(options.trafficLight);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const limit = Math.min(Math.max(options?.limit ?? 100, 1), 500);

  const rows = db
    .prepare(
      `SELECT video_id, url, title, channel, thumbnail, overall_status, traffic_light, match_count, checked_at
       FROM checks ${whereClause}
       ORDER BY checked_at DESC
       LIMIT ?`
    )
    .all(...params, limit);

  return rows.map((row) => ({
    videoId: String(row.video_id),
    url: String(row.url),
    title: String(row.title),
    channel: String(row.channel),
    thumbnail: String(row.thumbnail),
    overallStatus: String(row.overall_status) as OverallStatus,
    trafficLight: String(row.traffic_light) as TrafficLightLevel,
    matchCount: Number(row.match_count ?? 0),
    checkedAt: String(row.checked_at),
  }));
}

export function getExistingVideoMap(videoIds: string[]): Record<string, HistorySummaryItem> {
  const unique = Array.from(new Set(videoIds.filter(Boolean)));
  if (unique.length === 0) return {};

  const db = getDb();
  const placeholders = unique.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT video_id, url, title, channel, thumbnail, overall_status, traffic_light, match_count, checked_at
       FROM checks WHERE video_id IN (${placeholders})`
    )
    .all(...unique);

  const map: Record<string, HistorySummaryItem> = {};
  for (const row of rows) {
    const id = String(row.video_id);
    map[id] = {
      videoId: id,
      url: String(row.url),
      title: String(row.title),
      channel: String(row.channel),
      thumbnail: String(row.thumbnail),
      overallStatus: String(row.overall_status) as OverallStatus,
      trafficLight: String(row.traffic_light) as TrafficLightLevel,
      matchCount: Number(row.match_count ?? 0),
      checkedAt: String(row.checked_at),
    };
  }
  return map;
}

export function deleteHistoryItem(videoId: string): void {
  const db = getDb();
  db.prepare("DELETE FROM checks WHERE video_id = ?").run(videoId);
}

export function clearAllHistory(): void {
  const db = getDb();
  db.prepare("DELETE FROM checks").run();
}

export function getHistoryStats(): {
  total: number;
  notFound: number;
  suspectedReup: number;
  officialTikTok: number;
} {
  const db = getDb();
  const rows = db
    .prepare("SELECT overall_status, COUNT(*) as cnt FROM checks GROUP BY overall_status")
    .all();

  let total = 0;
  let notFound = 0;
  let suspectedReup = 0;
  let officialTikTok = 0;

  for (const row of rows) {
    const cnt = Number(row.cnt ?? 0);
    total += cnt;
    const status = String(row.overall_status);
    if (status === "NOT_FOUND") notFound = cnt;
    else if (status === "SUSPECTED_REUP") suspectedReup = cnt;
    else if (status === "OFFICIAL_TIKTOK") officialTikTok = cnt;
  }

  return { total, notFound, suspectedReup, officialTikTok };
}
