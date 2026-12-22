export type TrafficLightLevel = "RED" | "YELLOW" | "GREEN";

export type OverallStatus =
  | "NOT_FOUND"         // CHƯA THẤY TRÙNG
  | "SUSPECTED_REUP"    // NGHI NGỜ ĐÃ CÓ NGƯỜI LÀM
  | "OFFICIAL_TIKTOK";  // CHÍNH CHỦ CÓ TIKTOK

export type SearchMode = "apify" | "apify_serper" | "serper" | "gemini_grounding";

export type MatchConfidence = "HIGH" | "MEDIUM" | "LOW";

export type DeepVerifyVerdict =
  | "EXACT_REUP"
  | "SCRIPT_COPY"
  | "SAME_TOPIC_ONLY"
  | "UNRELATED"
  | "FAILED";

export interface DeepVerifyResult {
  verdict: DeepVerifyVerdict;
  method: "subtitle" | "audio_gemini" | "failed";
  score: number;
  matchedQuote?: string | null;
  tikTokExcerpt?: string | null;
  explanation: string;
}

export interface YouTubeMetadata {
  videoId: string;
  url: string;
  title: string;
  channel: string;
  channelUrl: string | null;
  uploadDate: string | null;
  hoursSinceUpload: number | null;
  isNewerThan48h: boolean;
  viewCount: number;
  duration: number;
  thumbnail: string;
  description: string;
  tags: string[];
  chapters: string[];
  officialTikTokHandle: string | null;
  officialTikTokUrl: string | null;
  hasTranscript: boolean;
  transcriptLanguage: string | null;
  transcriptSource: "manual" | "auto" | "yt-dlp" | "none";
  hook15s: string;
  intro60s: string;
  summaryExcerpt: string;
  fullTranscript?: string;
}

export interface KeywordItem {
  layer: 1 | 2 | 3 | 4;
  layerName: string;
  keyword: string;
  note?: string;
}

export interface KeywordLayers {
  layer1: string[]; // Tiêu đề gốc + tên kênh + handle TikTok chính chủ
  layer2: string[]; // 2-3 tiêu đề biến tấu / giật tít lách
  layer3: string[]; // Từ khóa lõi + part 1 / part 2
  layer4: string[]; // Câu Hook mở đầu 15 giây đầu
}

export interface TrafficLightResult {
  level: TrafficLightLevel;
  label: string;
  reasons: string[];
  warningNote: string | null;
}

export interface GeminiAnalysisResult {
  summaryVi: string;
  keywords: KeywordLayers;
  trafficLight: TrafficLightResult;
}

export interface RawTikTokCandidate {
  url: string;
  title: string;
  snippet: string;
  authorHandle: string | null;
  authorNickName?: string | null;
  matchedLayer: 1 | 2 | 3 | 4;
  queryUsed: string;
  playCount?: number;
  diggCount?: number;
  createTimeISO?: string;
  isPostedAfterYouTube?: boolean;
  isRecentReupTrack?: boolean;
  searchRank?: number;
  coverUrl?: string | null;
  subtitleUrl?: string | null;
  source?: "apify" | "serper" | "gemini_grounding";
}

export interface VerifiedTikTokMatch {
  url: string;
  title: string;
  snippet: string;
  authorHandle: string | null;
  authorNickName?: string | null;
  matchScore: number; // 0-100
  confidence: MatchConfidence;
  reason: string;
  isOfficialAccount: boolean;
  isLikelyDirectReup?: boolean;
  isPostedAfterYouTube?: boolean;
  isRecentReupTrack?: boolean;
  searchRank?: number;
  coverUrl?: string | null;
  subtitleUrl?: string | null;
  deepVerify?: DeepVerifyResult;
  matchedLayer: 1 | 2 | 3 | 4;
  playCount?: number;
  diggCount?: number;
  createTimeISO?: string;
  source?: "apify" | "serper" | "gemini_grounding";
}

export interface CheckResult {
  videoId: string;
  url: string;
  checkedAt: string;
  fromCache?: boolean;
  searchModeUsed: SearchMode;
  queriesExecuted: number;
  earlyExited: boolean;
  youtube: YouTubeMetadata;
  summaryVi: string;
  keywords: KeywordLayers;
  trafficLight: TrafficLightResult;
  overallStatus: OverallStatus;
  statusReason: string;
  matches: VerifiedTikTokMatch[];
  rawCandidateCount: number;
}

export interface HistorySummaryItem {
  videoId: string;
  url: string;
  title: string;
  channel: string;
  thumbnail: string;
  overallStatus: OverallStatus;
  trafficLight: TrafficLightLevel;
  matchCount: number;
  checkedAt: string;
}

export interface ApifyTokenSlotPublic {
  slot: number; // 1..8
  hasToken: boolean;
  masked: string;
}

export interface ApifyTokenSlotInput {
  slot: number; // 1..8
  token?: string;
  clear?: boolean;
}

export interface AppSettingsPublic {
  hasGeminiKey: boolean;
  geminiKeyMasked: string;
  hasSerperKey: boolean;
  serperKeyMasked: string;
  hasApifyToken: boolean;
  apifyTokenMasked: string;
  apifyTokenCount: number;
  apifyTokenSlots: ApifyTokenSlotPublic[];
  hasYoutubeApiKey: boolean;
  youtubeApiKeyMasked: string;
  hasYoutubeCookies: boolean;
  youtubeCookiesSource: "file" | "env" | "none";
  searchMode: SearchMode;
  earlyExit: boolean;
  useCache: boolean;
}

export interface AppSettingsInput {
  geminiApiKey?: string;
  serperApiKey?: string;
  clearSerperKey?: boolean;
  apifyApiToken?: string;
  clearApifyToken?: boolean;
  apifyTokenSlots?: ApifyTokenSlotInput[];
  youtubeApiKey?: string;
  clearYoutubeApiKey?: boolean;
  youtubeCookies?: string;
  clearYoutubeCookies?: boolean;
  searchMode?: SearchMode;
  earlyExit?: boolean;
  useCache?: boolean;
}

export type StreamEvent =
  | {
      type: "batch_start";
      total: number;
      items: { index: number; input: string; videoId: string | null }[];
    }
  | {
      type: "item_progress";
      index: number;
      videoId: string;
      step: "cache" | "youtube" | "gemini_analyze" | "search" | "gemini_verify" | "deep_verify" | "saving";
      message: string;
    }
  | {
      type: "item_complete";
      index: number;
      result: CheckResult;
    }
  | {
      type: "item_error";
      index: number;
      input: string;
      videoId: string | null;
      error: string;
    }
  | {
      type: "batch_done";
      succeeded: number;
      failed: number;
    };

export type DownloadQuality = "best" | "1080p" | "720p" | "480p" | "audio";

export type DownloadStreamMode = "direct_proxy" | "ffmpeg_pipe";

export interface PublicDownloadFormat {
  id: string;
  quality: DownloadQuality | "360p";
  label: string;
  resolution: string;
  ext: string;
  fileSize: number;
  fileName: string;
  mode: DownloadStreamMode;
  streamUrl: string;
  fps?: number | null;
  vcodec?: string | null;
  acodec?: string | null;
}

export interface ResolvedVideoInfo {
  sessionId: string;
  url: string;
  title: string;
  thumbnail: string | null;
  duration: number;
  platform: string;
  uploader: string | null;
  hasFfmpeg: boolean;
  cached: boolean;
  resolveMs: number;
  formats: PublicDownloadFormat[];
}

export type DownloadStreamEvent =
  | {
      type: "status";
      stage: "info" | "downloading" | "merging";
      message: string;
    }
  | {
      type: "progress";
      percent: number;
      downloadedBytes: number;
      totalBytes: number;
      speedBytes: number;
      eta: number | null;
      message: string;
    }
  | {
      type: "ready";
      token: string;
      downloadUrl: string;
      fileName: string;
      fileSize: number;
      title: string;
      ext: string;
      resolution: string;
      duration: number;
      hasFfmpeg: boolean;
      platform: string;
    }
  | {
      type: "error";
      error: string;
    };
