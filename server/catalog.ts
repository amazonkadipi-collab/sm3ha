import { createHash, randomBytes } from "node:crypto";

export type CatalogSong = {
  id: number;
  title: string;
  artist: string;
  artistSlug: string;
  album: string;
  slug: string;
  providerVideoId: string;
  providerUrl?: string;
  opaqueToken: string;
  thumbnailUrl: string;
  durationSeconds: number;
  isFeatured?: boolean;
  rightsStatus: "licensed" | "metadata_only" | "removed";
  availabilityStatus?: "available" | "removed";
};

export function normalizeArabic(value: string) {
  return value.toLocaleLowerCase("ar").normalize("NFKD").replace(/[\u064B-\u065F\u0670]/g, "").replace(/[إأآا]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي").trim();
}

const SEARCH_ACTION_WORDS = new Set(["تحميل", "تنزيل", "download", "mp3", "mp4"]);

/** Remove download/format boilerplate without discarding the actual topic (e.g. "اغاني"). */
export function normalizeSearchQuery(value: string) {
  const words = value.trim().split(/\s+/).filter(Boolean);
  const meaningful = words.filter(word => !SEARCH_ACTION_WORDS.has(normalizeArabic(word)));
  return meaningful.join(" ").trim() || words.join(" ");
}

export function makeSlug(value: string) {
  return normalizeArabic(value).replace(/[^a-zA-Z0-9\u0600-\u06FF]+/g, "-").replace(/^-+|-+$/g, "") || "song";
}

export function isLikelyMusicTitle(title: string, artist = "") {
  const value = normalizeArabic(`${title} ${artist}`).toLocaleLowerCase("en");
  const blocked = [
    /\bfull\s*(movie|film)\b/, /\b(movie|film)\s*full\b/, /\btrailer\b/, /\bteaser\b/,
    /\bepisode\b/, /\bep\s*\d+\b/, /\bpart\s*[1-9]\b/, /\bseason\s*\d+\b/,
    /\bseries\b/, /\bdocumentary\b/, /\bshort\s*film\b/, /\bweb\s*series\b/,
    /\bmovie\s*202\d\b/, /\bfilm\s*202\d\b/, /\bmafia\s*movie\b/,
    /\bmy\s+(white|babysitter)\b/, /\bhorror\s+movies?\b/, /\bthe\s+last\s+don\b/,
    /\b(tutorial|walkthrough|podcast|gameplay|vlog|documentary|news report)\b/,
    /\b(how to download|download (?:songs|music|mp3|videos)|youtube downloader|song downloader|mp3 downloader)\b/,
    /(?:^|\s)(?:فيلم|افلام|مسلسل|مسلسلات|حلقة|الحلقه|بودكاست|دروس|كورس|ديناصورات|حيوانات|مباراة|مباريات|تمثيلية|تمثيليه|سهرات|اذاعة)(?:\s|$)/,
    /(?:شرح|طريقه|كيفيه)\s+(?:تحميل|تنزيل|حفظ|استخراج)\s+(?:اغاني|اغنيه|فيديو|فيديوهات|الموسيقي|موسيقي)/,
    /(?:تحميل|تنزيل)\s+(?:ال)?(?:اغاني|اغنيه|فيديو|فيديوهات)\s+(?:من|على)\s+(?:ال)?يوتيوب/,
  ];
  return !blocked.some(pattern => pattern.test(value));
}

const genericKeywordTokens = new Set(["official", "lyric", "lyrics", "video", "music", "audio", "mp3", "mp4", "song", "songs", "full", "live", "new", "remix", "cover", "channel", "topic", "2024", "2025", "2026", "download", "film", "movie", "episode", "trailer", "teaser", "series", "documentary", "podcast", "tutorial", "gameplay", "vlog", "news", "review", "reaction", "short", "shorts", "تحميل", "تنزيل", "اغاني", "اغنيه", "جديد", "جديده", "فيديو", "موسيقي", "كلمات", "حالات", "واتس", "ترند", "تيك", "توك", "كليب", "لايف", "رسمي", "فيلم", "افلام", "مسلسل"]);
const allowedGenericKeywordPhrases = new Set(["اغاني", "اغاني mp3", "اغاني mp4", "اغاني mp3 mp4", "اغاني جديد", "اغاني جديده", "اغاني عربيه", "اغاني مغربيه", "اغاني راي", "اغاني خليجيه", "اغاني مصريه", "اغاني جزائريه", "اغاني تونسيه", "اغاني عراقيه", "اغاني سودانيه", "اغاني شعبيه", "اغاني قديمه", "تحميل اغاني", "تحميل اغاني mp3", "تحميل اغاني mp4", "تحميل اغاني سمعها mp3", "تحميل اغنيه", "تحميل موسيقي", "تنزيل اغاني", "اغاني mp3 mp4", "حالات واتس", "فيديو كليب"]);

export function isIndexableKeywordQuery(query: string) {
  const normalized = normalizeArabic(query).replace(/\s+/g, " ").trim();
  if (!normalized) return false;
  if (allowedGenericKeywordPhrases.has(normalized)) return true;
  const tokens = normalized.replace(/[^a-z0-9\u0600-\u06FF\s]/gi, " ").split(/\s+/).filter(token => token.length >= 2);
  return tokens.length > 0 && tokens.some(token => !genericKeywordTokens.has(token));
}
export function mergeKeywordResultSlugs(existing: unknown, incoming: string[], limit = 500) {
  const previous = Array.isArray(existing) ? existing.map(String) : [];
  return Array.from(new Set([...previous, ...incoming])).filter(Boolean).slice(0, Math.max(1, limit));
}

export function createOpaqueToken(seed?: string) {
  if (seed) return `d_${createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
  return `d_${randomBytes(16).toString("hex")}`;
}

export function formatDuration(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const remainder = String(seconds % 60).padStart(2, "0");
  return `${minutes}:${remainder}`;
}
