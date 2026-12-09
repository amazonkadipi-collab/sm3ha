import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import { createOpaqueToken, isIndexableKeywordQuery, isLikelyMusicTitle, makeSlug, mergeKeywordResultSlugs, normalizeArabic } from "./catalog";
import type { CatalogSong } from "./catalog";

let client: SupabaseClient | null = null;

export function getSupabaseAdmin() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  if (!client) client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return client;
}

export function hashOpaqueToken(token: string) { return createHash("sha256").update(token).digest("hex"); }

export async function persistImportedRows(rows: Array<{ title: string; artist: string; providerVideoId: string; provider?: string; providerUrl?: string; rightsStatus?: "licensed" | "metadata_only"; thumbnailUrl?: string; durationSeconds?: number }>) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return { accepted: 0, acceptedSlugs: [], status: "database_unavailable" as const };

  // Normalize and deduplicate before writing. Search providers can return the
  // same video more than once, and duplicate slugs would make a whole bulk upsert fail.
  const uniqueRows: typeof rows = [];
  const seenProviderIds = new Set<string>();
  const seenSlugs = new Set<string>();
  for (const row of rows) {
    const title = row.title?.trim();
    const artist = row.artist?.trim();
    const providerVideoId = row.providerVideoId?.trim();
    if (!title || !artist || !providerVideoId) continue;
    const provider = row.provider ?? "youtube";
    const slug = makeSlug(`${artist}-${title}`);
    const videoKey = `${provider}:${providerVideoId}`;
    if (seenProviderIds.has(videoKey) || seenSlugs.has(slug)) continue;
    seenProviderIds.add(videoKey);
    seenSlugs.add(slug);
    uniqueRows.push({ ...row, title, artist, providerVideoId, provider });
  }
  if (!uniqueRows.length) return { accepted: 0, acceptedSlugs: [], status: "persisted" as const };

  const { data: batch, error: batchError } = await supabase
    .from("import_batches")
    .insert({ source: "search", total_rows: rows.length, status: "completed" })
    .select("id")
    .single();
  if (batchError || !batch) {
    console.warn("[Supabase] import batch create failed:", batchError?.message ?? "Missing batch row");
    return { accepted: 0, acceptedSlugs: [], status: "database_error" as const };
  }

  const artistPayload = Array.from(new Map(uniqueRows.map(row => {
    const slug = makeSlug(row.artist);
    return [slug, { name: row.artist, slug }];
  })).values());
  const artistSlugs = artistPayload.map(row => row.slug);

  const { error: artistUpsertError } = await supabase
    .from("artists")
    .upsert(artistPayload, { onConflict: "slug" });
  if (artistUpsertError) {
    console.warn("[Supabase] artist bulk upsert failed:", artistUpsertError.message);
    await supabase.from("import_rows").insert(uniqueRows.map(row => ({
      batch_id: batch.id, provider_video_id: row.providerVideoId, title: row.title,
      artist: row.artist, slug: makeSlug(`${row.artist}-${row.title}`),
      status: "failed", error_message: artistUpsertError.message,
    })));
    await supabase.from("import_batches").update({ accepted_rows: 0, duplicate_rows: rows.length }).eq("id", batch.id);
    return { accepted: 0, acceptedSlugs: [], status: "database_error" as const };
  }

  const { data: artists, error: artistReadError } = await supabase
    .from("artists")
    .select("id,slug")
    .in("slug", artistSlugs);
  if (artistReadError) {
    console.warn("[Supabase] artist lookup after upsert failed:", artistReadError.message);
    await supabase.from("import_batches").update({ accepted_rows: 0, duplicate_rows: rows.length }).eq("id", batch.id);
    return { accepted: 0, acceptedSlugs: [], status: "database_error" as const };
  }
  const artistIds = new Map((artists ?? []).map((artist: any) => [artist.slug, artist.id]));

  // Never reactivate records that were explicitly removed (for example, after a
  // takedown). New search results may be catalogued, but removed rows stay removed.
  const videoIds = uniqueRows.map(row => row.providerVideoId);
  const { data: priorRows, error: priorReadError } = await supabase
    .from("songs")
    .select("provider,provider_video_id,status")
    .in("provider_video_id", videoIds);
  if (priorReadError) console.warn("[Supabase] existing media status lookup failed:", priorReadError.message);
  const removedKeys = new Set((priorRows ?? [])
    .filter((row: any) => row.status === "removed")
    .map((row: any) => `${row.provider}:${row.provider_video_id}`));

  const prepared = uniqueRows.flatMap(row => {
    const provider = row.provider ?? "youtube";
    const slug = makeSlug(`${row.artist}-${row.title}`);
    const artistId = artistIds.get(makeSlug(row.artist));
    if (!artistId || removedKeys.has(`${provider}:${row.providerVideoId}`)) return [];
    const token = createOpaqueToken(`${row.providerVideoId}:${slug}`);
    const directSource = /^https:\/\//i.test(row.providerUrl ?? "") &&
      !/(^|\/\/)(?:www\.)?(?:[a-z0-9-]+\.)*youtube\.com\//i.test(row.providerUrl ?? "") &&
      !/^(?:https?:\/\/)?(?:www\.)?youtu\.be\//i.test(row.providerUrl ?? "");
    const rightsStatus = row.rightsStatus === "licensed" && directSource ? "licensed" : "metadata_only";
    return [{
      row, provider, slug,
      payload: {
        title: row.title,
        normalized_title: normalizeArabic(row.title),
        slug,
        artist_id: artistId,
        provider,
        provider_video_id: row.providerVideoId,
        provider_url: row.providerUrl ?? null,
        thumbnail_url: row.thumbnailUrl ?? null,
        duration_seconds: row.durationSeconds ?? 0,
        rights_status: rightsStatus,
        opaque_token_hash: hashOpaqueToken(token),
        status: "active",
      },
    }];
  });

  let savedRows: Array<{ slug: string; provider: string; provider_video_id: string }> = [];
  let songErrorMessage: string | null = null;
  if (prepared.length) {
    const { data, error: songError } = await supabase
      .from("songs")
      .upsert(prepared.map(item => item.payload), { onConflict: "provider,provider_video_id" })
      .select("slug,provider,provider_video_id");
    if (songError) {
      songErrorMessage = songError.message;
      console.warn("[Supabase] songs bulk upsert failed:", songError.message);
    } else {
      savedRows = (data ?? []) as typeof savedRows;
    }
  }

  const savedKeys = new Set(savedRows.map(row => `${row.provider}:${row.provider_video_id}`));
  const acceptedRows = prepared.filter(item => savedKeys.has(`${item.provider}:${item.row.providerVideoId}`));
  const acceptedSlugs = Array.from(new Set(acceptedRows.map(item => item.slug)));
  const importRows = uniqueRows.map(row => {
    const provider = row.provider ?? "youtube";
    const slug = makeSlug(`${row.artist}-${row.title}`);
    const accepted = acceptedSlugs.includes(slug) && !songErrorMessage;
    const removed = removedKeys.has(`${provider}:${row.providerVideoId}`);
    return {
      batch_id: batch.id,
      provider_video_id: row.providerVideoId,
      title: row.title,
      artist: row.artist,
      slug,
      status: accepted ? "accepted" : "failed",
      error_message: accepted ? null : songErrorMessage ?? (removed ? "Previously removed item preserved" : "Artist mapping or song write failed"),
    };
  });
  const { error: importRowsError } = await supabase.from("import_rows").insert(importRows);
  if (importRowsError) console.warn("[Supabase] import row audit write failed:", importRowsError.message);

  const accepted = acceptedRows.length;
  const { error: batchUpdateError } = await supabase.from("import_batches")
    .update({ accepted_rows: accepted, duplicate_rows: Math.max(0, rows.length - accepted) })
    .eq("id", batch.id);
  if (batchUpdateError) console.warn("[Supabase] import batch update failed:", batchUpdateError.message);

  // Keyword enrichment is non-critical to the archive write. Keep it separate so
  // a slow keyword index never discards the actual persisted search results.
  if (acceptedRows.length) {
    const acceptedInput = acceptedRows.map(item => item.row);
    void indexCatalogText(acceptedInput).catch(error => {
      console.warn("[Supabase] background catalog indexing failed:", error instanceof Error ? error.message : error);
    });
  }

  return {
    accepted,
    acceptedSlugs,
    status: songErrorMessage ? "database_error" as const : "persisted" as const,
  };
}

const KEYWORD_STOPWORDS = new Set([
  "في", "من", "الى", "إلى", "عن", "على", "مع", "هذا", "هذه", "ذلك", "تلك", "هو", "هي",
  "هم", "هن", "ما", "ماذا", "متى", "كيف", "لماذا", "اين", "أين", "هل", "لا", "لم", "لن",
  "ان", "أن", "إن", "او", "أو", "و", "يا", "ثم", "كان", "كانت", "يكون", "كل", "أي", "اي",
  "the", "a", "an", "of", "to", "in", "on", "for", "and", "or", "de", "la", "le", "les", "des"
]);

function isMeaningfulKeyword(value: string) {
  const normalized = value.trim();
  if (!normalized || normalized.length < 2 || normalized.length > 120) return false;
  const words = normalized.split(" ").filter(Boolean);
  if (/^\d+$/.test(normalized)) return false;
  if (words.length > 1) return true;
  return normalized.length >= 3 && !KEYWORD_STOPWORDS.has(normalized);
}

function keywordCandidates(query: string) {
  const normalized = normalizeArabic(query)
    .replace(/[\u0000-\u001F]/g, " ")
    .replace(/[^a-z0-9\u0600-\u06FF\s]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return [];
  const words = normalized.split(" ").filter(word => word.length >= 2 && word.length <= 80 && !KEYWORD_STOPWORDS.has(word));
  const candidates = new Set<string>();
  if (isMeaningfulKeyword(normalized)) candidates.add(normalized);
  if (normalized.split(" ").length <= 1 && isMeaningfulKeyword(normalized)) candidates.add(normalized);
  for (let size = 2; size <= Math.min(words.length, 4); size += 1) {
    for (let i = 0; i + size <= words.length; i += 1) {
      const phrase = words.slice(i, i + size).join(" ");
      if (isMeaningfulKeyword(phrase)) candidates.add(phrase);
    }
  }
  return Array.from(candidates).filter(isMeaningfulKeyword);
}

async function saveKeyword(supabase: SupabaseClient, query: string, resultSlugs: string[], source: string, countSearch: boolean) {
  const normalizedQuery = normalizeArabic(query).replace(/\s+/g, " ").trim();
  const incomingSlugs = Array.from(new Set(resultSlugs)).filter(Boolean).slice(0, 50);
  if (!normalizedQuery) return false;
  const slug = makeSlug(normalizedQuery);
  if (!slug) return false;
  const { data: existing } = await supabase.from("catalog_keywords").select("search_count,result_slugs,result_count,source,indexable").eq("slug", slug).maybeSingle();
  // A not-yet-indexable keyword must keep accumulating candidates across imports.
  // Every accumulated slug is revalidated against active, relevant songs below,
  // so retaining candidates does not automatically make a page indexable.
  const mergedSlugs = mergeKeywordResultSlugs(existing?.result_slugs, incomingSlugs);
  const searchCount = Number(existing?.search_count ?? 0) + (countSearch ? 1 : 0);
  const now = new Date().toISOString();
  const genericTokens = new Set(["تحميل", "تنزيل", "download", "mp3", "mp4", "اغاني", "اغنية"]);
  const meaningfulTokens = normalizedQuery
    .replace(/[^a-z0-9\u0600-\u06FF\s]/gi, " ")
    .split(/\s+/)
    .filter(token => token.length >= 2 && !genericTokens.has(token));
  let indexable = false;
  let verifiedSlugs = mergedSlugs;
  if (isIndexableKeywordQuery(normalizedQuery) && mergedSlugs.length >= 3) {
    const { data: matchedRows, error: relevanceError } = await supabase
      .from("songs")
      .select("slug,title,normalized_title,artist:artists(name)")
      .in("slug", mergedSlugs)
      .eq("status", "active")
      .neq("rights_status", "demo");
    if (relevanceError) {
      // Do not newly publish a page when its live relevance could not be checked.
      indexable = Boolean(existing?.indexable);
      console.warn("[Supabase] keyword relevance check failed:", relevanceError.message);
    } else {
      const activeRows = matchedRows ?? [];
      const relevantRows = meaningfulTokens.length > 1
        ? activeRows.filter((row: any) => {
            const searchableWords = new Set(
              normalizeArabic([
                row.normalized_title || row.title || "",
                row.slug || "",
                row.artist?.name || "",
              ].join(" "))
                .replace(/[^a-z0-9\u0600-\u06FF\s]/gi, " ")
                .split(/\s+/)
                .filter(Boolean)
            );
            return meaningfulTokens.every(token => searchableWords.has(token));
          })
        : activeRows;
      verifiedSlugs = relevantRows.map((row: any) => String(row.slug)).filter(Boolean).slice(0, 500);
      indexable = verifiedSlugs.length >= 3;
    }
  }
  const { error } = await supabase.from("catalog_keywords").upsert({
    query: normalizedQuery, slug, title: `تحميل ${normalizedQuery} Mp3 Mp4`, language: "ar", source: existing?.source ?? source,
    result_count: verifiedSlugs.length, result_slugs: verifiedSlugs, indexable,
    search_count: searchCount, last_searched_at: countSearch ? now : undefined, updated_at: now, status: "active"
  }, { onConflict: "slug" });
  if (error) { console.warn("[Supabase] keyword upsert failed:", error.message); return false; }
  return true;
}

export function extractYouTubeTitleQueries(rows: Array<{ title: string; artist: string; providerVideoId: string }>, limit = 50) {
  const candidates = new Set<string>();
  for (const row of rows) {
    for (const candidate of keywordCandidates(row.title)) if (candidate.includes(" ")) candidates.add(candidate);
    for (const candidate of keywordCandidates(`${row.artist} ${row.title}`)) if (candidate.includes(" ")) candidates.add(candidate);
  }
  return Array.from(candidates).slice(0, Math.max(1, limit));
}

export async function indexYouTubeTitleQueries(rows: Array<{ title: string; artist: string; providerVideoId: string }>) {
  const supabase = getSupabaseAdmin(); if (!supabase) return 0;
  let indexed = 0;
  for (const row of rows) {
    const songSlug = makeSlug(`${row.artist}-${row.title}`); if (!songSlug) continue;
    for (const candidate of new Set(extractYouTubeTitleQueries([row], 50))) if (await saveKeyword(supabase, candidate, [songSlug], "youtube-title", false)) indexed += 1;
  }
  return indexed;
}

export async function upsertCatalogKeyword(query: string, resultSlugs: string[], source = "search", countSearch = true) {
  const supabase = getSupabaseAdmin();
  const normalizedQuery = normalizeArabic(query).replace(/\s+/g, " ").trim();
  const uniqueSlugs = Array.from(new Set(resultSlugs)).filter(Boolean).slice(0, 50);
  if (!supabase || !normalizedQuery) return false;
  if (!(await saveKeyword(supabase, normalizedQuery, uniqueSlugs, source, countSearch))) return false;
  if (countSearch) for (const candidate of keywordCandidates(normalizedQuery).filter(candidate => candidate !== normalizedQuery && candidate.includes(" "))) await saveKeyword(supabase, candidate, uniqueSlugs, "search-derived", false);
  return true;
}

export async function indexCatalogText(rows: Array<{ title: string; artist: string; providerVideoId: string; provider?: string; thumbnailUrl?: string; durationSeconds?: number; album?: string }>) {
  const supabase = getSupabaseAdmin(); if (!supabase) return 0; const candidates = new Map<string, string[]>();
  for (const row of rows) {
    const songSlug = makeSlug(`${row.artist}-${row.title}`);
    const texts = [row.title, row.artist, row.album ?? "", `${row.artist} ${row.title}`, `${row.title} ${row.artist}`];
    for (const text of texts) for (const candidate of keywordCandidates(text)) {
      if (!candidate.includes(" ")) continue;
      const list = candidates.get(candidate) ?? []; if (!list.includes(songSlug)) list.push(songSlug); candidates.set(candidate, list);
    }
  }
  let indexed = 0; for (const [candidate, slugs] of candidates) if (slugs.length > 0 && await saveKeyword(supabase, candidate, slugs, "catalog", false)) indexed += 1;
  return indexed;
}

export async function listCatalogKeywords(limit = 20) {
  const supabase = getSupabaseAdmin(); if (!supabase) return null;
  const safeLimit = Math.min(Math.max(limit, 1), 50);
  const query = supabase.from("catalog_keywords").select("query,slug,title,result_count,result_slugs,status,last_searched_at,updated_at,search_count").eq("status", "active").eq("indexable", true).order("last_searched_at", { ascending: false, nullsFirst: false }).order("updated_at", { ascending: false }).limit(safeLimit);
  // Home must never remain in a loading state because an optional SEO/catalog
  // feed is slow or temporarily unavailable. Return an empty feed after a
  // short server-side deadline; Home already has a local Arabic fallback list.
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("catalog keyword query timeout")), 4000));
  try {
    const { data, error } = await Promise.race([query, timeout]);
    if (error) { console.warn("[Supabase] keyword list failed:", error.message); return []; }
    return data ?? [];
  } catch (error) {
    console.warn("[Supabase] keyword list unavailable:", error instanceof Error ? error.message : error);
    return [];
  }
}

export async function findCatalogKeyword(slug: string) {
  const supabase = getSupabaseAdmin(); if (!supabase) return null;
  const { data, error } = await supabase.from("catalog_keywords").select("query,slug,title,result_count,result_slugs,status,indexable").eq("slug", slug).eq("status", "active").eq("indexable", true).maybeSingle();
  if (error) { console.warn("[Supabase] keyword lookup failed:", error.message); return null; } return data;
}

export async function listKeywordsForSong(songSlug: string, limit = 8) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !songSlug) return [];
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 20);
  const { data, error } = await supabase.from("catalog_keywords")
    .select("query,slug")
    .eq("status", "active")
    .eq("indexable", true)
    .filter("result_slugs", "cs", JSON.stringify([songSlug]))
    .order("search_count", { ascending: false })
    .order("updated_at", { ascending: false })
    .limit(safeLimit);
  if (error) { console.warn("[Supabase] related keyword lookup failed:", error.message); return []; }
  const genericTokens = new Set(["official", "lyric", "lyrics", "video", "music", "audio", "mp3", "mp4", "song", "songs", "full", "live", "new", "remix", "cover", "channel", "topic", "2024", "2025", "2026", "تحميل", "تنزيل", "اغاني", "اغنيه", "جديد", "جديده", "فيديو", "موسيقي", "موسيقى", "كلمات", "حالات", "واتس", "ترند", "تيك", "توك", "كليب", "لايف", "رسمي"]);
  const allowedCategoryPhrases = new Set(["اغاني", "اغاني جديد", "اغاني جديده", "اغاني عربيه", "اغاني مغربيه", "اغاني راي", "اغاني خليجيه", "اغاني مصريه", "اغاني جزائريه", "اغاني تونسيه", "اغاني عراقيه", "اغاني سودانيه", "اغاني شعبيه", "اغاني قديمه", "حالات واتس"]);
  return (data ?? []).filter((item: any) => {
    const normalized = normalizeArabic(item.query ?? "").trim();
    if (allowedCategoryPhrases.has(normalized)) return true;
    const tokens = normalized.split(/\s+/).filter(Boolean);
    return tokens.length > 0 && tokens.some(token => !genericTokens.has(token));
  }).slice(0, safeLimit);
}
export async function setCatalogKeywordIndexable(slug: string, indexable: boolean) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !slug) return false;
  const { error } = await supabase.from("catalog_keywords").update({ indexable, updated_at: new Date().toISOString() }).eq("slug", slug);
  if (error) { console.warn("[Supabase] keyword indexability update failed:", error.message); return false; }
  return true;
}

export async function listSitemapKeywords(offset = 0, limit = 1000) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return [];
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 1000);
  const safeOffset = Math.max(Math.trunc(offset), 0);
  const required = safeOffset + safeLimit;
  const eligible: Array<{ slug: string; updated_at: string }> = [];
  let rawOffset = 0;
  while (eligible.length < required) {
    const { data, error } = await supabase.from("catalog_keywords")
      .select("slug,query,updated_at")
      .eq("status", "active")
      .eq("indexable", true)
      .order("updated_at", { ascending: false })
      .range(rawOffset, rawOffset + 999);
    if (error) { console.warn("[Supabase] sitemap keyword query failed:", error.message); return eligible.slice(safeOffset, required); }
    const rows = data ?? [];
    eligible.push(...rows.filter((row: any) => isIndexableKeywordQuery(row.query ?? "")).map((row: any) => ({ slug: row.slug, updated_at: row.updated_at })));
    if (rows.length < 1000) break;
    rawOffset += rows.length;
  }
  return eligible.slice(safeOffset, required);
}

export async function countIndexableKeywords() {
  const supabase = getSupabaseAdmin();
  if (!supabase) return 0;
  let offset = 0;
  let total = 0;
  while (true) {
    const { data, error } = await supabase.from("catalog_keywords")
      .select("query")
      .eq("status", "active")
      .eq("indexable", true)
      .range(offset, offset + 999);
    if (error) { console.warn("[Supabase] keyword count failed:", error.message); return total; }
    const rows = data ?? [];
    total += rows.filter((row: any) => isIndexableKeywordQuery(row.query ?? "")).length;
    if (rows.length < 1000) break;
    offset += rows.length;
  }
  return total;
}

export async function updateSupabaseSongStatus(slug: string, status: "available" | "removed") {
  const supabase = getSupabaseAdmin(); if (!supabase) return null; const { error } = await supabase.from("songs").update({ status: status === "available" ? "active" : "removed" }).eq("slug", slug); if (error) throw new Error(error.message); return { slug, status };
}

export function mapSupabaseSong(row: any): CatalogSong {
  const artist = row.artist ?? (Array.isArray(row.artists) ? row.artists[0] : row.artists) ?? {};
  const album = row.album ?? (Array.isArray(row.albums) ? row.albums[0] : row.albums) ?? {};
  return {
    id: Number(String(row.id).replace(/\D/g, "").slice(-9) || 0),
    title: row.title,
    artist: artist.name ?? row.artist_name ?? "",
    artistSlug: artist.slug ?? row.artist_slug ?? "",
    album: album.title ?? row.album_title ?? "",
    slug: row.slug,
    providerVideoId: row.provider_video_id,
    opaqueToken: row.opaque_token ?? row.opaqueToken ?? createOpaqueToken(`${row.provider_video_id}:${row.slug}`),
    providerUrl: row.provider_url ?? row.providerUrl ?? undefined,
    thumbnailUrl: row.thumbnail_url ?? "",
    durationSeconds: row.duration_seconds ?? 0,
    isFeatured: Boolean(row.is_featured),
    rightsStatus: row.rights_status === "licensed" ? "licensed" : row.rights_status === "metadata_only" ? "metadata_only" : "removed",
    availabilityStatus: row.status === "removed" ? "removed" : "available",
  };
}

export async function listSitemapSongs(offset = 0, limit = 1000) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return [];
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 1000);
  const safeOffset = Math.max(Math.trunc(offset), 0);
  const required = safeOffset + safeLimit;
  const eligible: Array<{ slug: string; updated_at: string; created_at: string }> = [];
  let rawOffset = 0;

  // Filter eligible songs before applying the sitemap offset. Filtering only
  // after range() can skip valid songs and make later sitemap chunks incomplete.
  while (eligible.length < required) {
    const { data, error } = await supabase.from("songs")
      .select("slug,title,updated_at,created_at,rights_status,artist:artists(name)")
      .eq("status", "active")
      .neq("rights_status", "demo")
      .order("updated_at", { ascending: false })
      .range(rawOffset, rawOffset + 999);
    if (error) { console.warn("[Supabase] sitemap song query failed:", error.message); return eligible.slice(safeOffset, required); }
    const rows = data ?? [];
    eligible.push(...rows.filter((row: any) => isLikelyMusicTitle(row.title ?? "", row.artist?.name ?? ""))
      .map((row: any) => ({ slug: row.slug, updated_at: row.updated_at, created_at: row.created_at })));
    if (rows.length < 1000) break;
    rawOffset += rows.length;
  }
  return eligible.slice(safeOffset, required);
}

export async function countIndexableSongs() {
  const supabase = getSupabaseAdmin();
  if (!supabase) return 0;
  let offset = 0;
  let total = 0;
  while (true) {
    const { data, error } = await supabase.from("songs")
      .select("id,title,artist:artists(name)")
      .eq("status", "active")
      .neq("rights_status", "demo")
      .order("updated_at", { ascending: false })
      .range(offset, offset + 999);
    if (error) { console.warn("[Supabase] song count failed:", error.message); return total; }
    const rows = data ?? [];
    total += rows.filter((row: any) => isLikelyMusicTitle(row.title ?? "", row.artist?.name ?? "")).length;
    if (rows.length < 1000) break;
    offset += rows.length;
  }
  return total;
}

export async function listSitemapArtists(offset = 0, limit = 1000) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return [];
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 1000);
  const safeOffset = Math.max(Math.trunc(offset), 0);
  const required = safeOffset + safeLimit;
  const eligible: Array<{ slug: string; created_at: string }> = [];
  let rawOffset = 0;

  // Filter before applying the sitemap offset. Filtering after range() can
  // silently omit eligible artists because the DB page is not the SEO page.
  while (eligible.length < required) {
    const { data, error } = await supabase.from("artists")
      .select("slug,created_at,name,songs!inner(status,rights_status,title)")
      .eq("songs.status", "active")
      .neq("songs.rights_status", "demo")
      .order("created_at", { ascending: false })
      .range(rawOffset, rawOffset + 999);
    if (error) { console.warn("[Supabase] sitemap artist query failed:", error.message); return eligible.slice(safeOffset, required); }
    const rows = data ?? [];
    for (const row of rows as any[]) {
      const qualifyingSongs = Array.isArray(row.songs)
        ? row.songs.filter((song: any) => isLikelyMusicTitle(song.title ?? "", row.name ?? ""))
        : [];
      if (qualifyingSongs.length >= 3) eligible.push({ slug: row.slug, created_at: row.created_at });
    }
    if (rows.length < 1000) break;
    rawOffset += rows.length;
  }
  return eligible.slice(safeOffset, required);
}

export async function countSitemapArtists() {
  const supabase = getSupabaseAdmin();
  if (!supabase) return 0;
  let rawOffset = 0;
  let total = 0;
  while (true) {
    const { data, error } = await supabase.from("artists")
      .select("id,name,songs!inner(status,rights_status,title)")
      .eq("songs.status", "active")
      .neq("songs.rights_status", "demo")
      .order("created_at", { ascending: false })
      .range(rawOffset, rawOffset + 999);
    if (error) { console.warn("[Supabase] artist count failed:", error.message); return total; }
    const rows = data ?? [];
    total += (rows as any[]).filter((row: any) => {
      const qualifyingSongs = Array.isArray(row.songs)
        ? row.songs.filter((song: any) => isLikelyMusicTitle(song.title ?? "", row.name ?? ""))
        : [];
      return qualifyingSongs.length >= 3;
    }).length;
    if (rows.length < 1000) break;
    rawOffset += rows.length;
  }
  return total;
}

export async function listSitemapAlbums(offset = 0, limit = 1000) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return [];
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 1000);
  const safeOffset = Math.max(Math.trunc(offset), 0);
  const { data, error } = await supabase.from("albums")
    .select("slug,created_at")
    .order("created_at", { ascending: false })
    .range(safeOffset, safeOffset + safeLimit - 1);
  if (error) { console.warn("[Supabase] sitemap album query failed:", error.message); return []; }
  return data ?? [];
}

export async function countSitemapAlbums() {
  const supabase = getSupabaseAdmin();
  if (!supabase) return 0;
  const { count, error } = await supabase.from("albums")
    .select("id", { count: "exact", head: true });
  if (error) { console.warn("[Supabase] album count failed:", error.message); return 0; }
  return count ?? 0;
}
