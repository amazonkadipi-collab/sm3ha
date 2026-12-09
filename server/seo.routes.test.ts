import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { mapSupabaseSong } from "./supabase";
import { isIndexableKeywordQuery, mergeKeywordResultSlugs } from "./catalog";

const root = resolve(import.meta.dirname, "..");
const read = (relative: string) => readFileSync(resolve(root, relative), "utf8");

describe("SEO and reference workflow contracts", () => {
  it("excludes generic metadata-only keyword pages but preserves real music intents", () => {
    expect(isIndexableKeywordQuery("official lyric video")).toBe(false);
    expect(isIndexableKeywordQuery("film")).toBe(false);
    expect(isIndexableKeywordQuery("اغاني جديده")).toBe(true);
    expect(isIndexableKeywordQuery("عمرو دياب")).toBe(true);
    const staticRoutes = read("server/static.ts");
    expect(staticRoutes).toContain("findCatalogKeyword(slug) ?? await findCatalogKeyword(makeSlug(searchQuery))");
    expect(staticRoutes).toContain("const resolvedQuery = record?.query || keyword");
    expect(staticRoutes).toContain("isIndexableKeywordQuery(resolvedQuery) && songs.length >= 3");
  });


  it("applies song sitemap offsets after filtering eligible music rows", () => {
    const supabase = read("server/supabase.ts");
    expect(supabase).toContain("const required = safeOffset + safeLimit");
    expect(supabase).toContain("eligible.push(...rows.filter");
    expect(supabase).toContain("return eligible.slice(safeOffset, required)");
  });


  it("links song detail pages to relevant indexable keyword pages", () => {
    const supabase = read("server/supabase.ts");
    const staticRoutes = read("server/static.ts");
    expect(supabase).toContain('.filter("result_slugs", "cs", JSON.stringify([songSlug]))');
    expect(supabase).toContain("allowedCategoryPhrases");
    expect(supabase).toContain("genericTokens.has(token)");
    expect(supabase).toContain('.eq("indexable", true)');
    expect(supabase).toContain("searchableWords.has(token)");
    expect(staticRoutes).toContain("listKeywordsForSong(song.slug, 8)");
    const catalog = read("server/catalog.ts");
    expect(catalog).toContain("normalizeArabic(`${title} ${artist}`)");
    expect(catalog).toContain("youtube downloader");
    expect(staticRoutes).toContain('aria-label="عمليات بحث مرتبطة"');
  });


  it("accumulates non-indexable keyword candidates without trusting them blindly", () => {
    expect(mergeKeywordResultSlugs(["song-a", "song-b"], ["song-c", "song-a"])).toEqual(["song-a", "song-b", "song-c"]);
    expect(mergeKeywordResultSlugs(null, ["song-a"])).toEqual(["song-a"]);
    expect(mergeKeywordResultSlugs(["song-a", "song-b"], ["song-c"], 2)).toEqual(["song-a", "song-b"]);
    const db = read("server/supabase.ts");
    expect(db).toContain("A not-yet-indexable keyword must keep accumulating candidates");
    expect(db).toContain("verifiedSlugs.length >= 3");
  });

  it("adds a real result list to keyword collection structured data", () => {
    const staticRoutes = read("server/static.ts");
    expect(staticRoutes).toContain('"@type": "ItemList"');
    expect(staticRoutes).toContain("numberOfItems: songs.length");
    expect(staticRoutes).toContain('absoluteUrl(req, "/song/" + encodeURIComponent(song.slug))');
  });


  it("maps Supabase artist and album joins to the song's canonical internal links", () => {
    const song = mapSupabaseSong({
      id: "song-1",
      title: "Derniere Danse",
      slug: "indila-derniere-danse",
      provider_video_id: "video123",
      artists: { name: "Indila", slug: "indila" },
      albums: { title: "Mini World" },
      rights_status: "metadata_only",
      status: "active",
    });

    expect(song.artist).toBe("Indila");
    expect(song.artistSlug).toBe("indila");
    expect(song.album).toBe("Mini World");

    const arrayJoin = mapSupabaseSong({
      id: "song-2",
      title: "Song",
      slug: "artist-song",
      provider_video_id: "video456",
      artists: [{ name: "Artist", slug: "artist" }],
      albums: [{ title: "Album" }],
    });
    expect(arrayJoin.artistSlug).toBe("artist");
    expect(arrayJoin.album).toBe("Album");
  });

  it("keeps thin artist detail pages out of indexable output", () => {
    const staticRoutes = read("server/static.ts");
    expect(staticRoutes).toContain("indexable = artist.songs.length >= 3");
    expect(staticRoutes).toContain('rendered.indexable === false ? "noindex, follow" : "index, follow"');
    const supabase = read("server/supabase.ts");
    expect(supabase).toContain("qualifyingSongs.length >= 3");
  });


  it("keeps SEO metadata and page workflows aligned with current routes", () => {
    const seo = read("client/src/lib/seo.ts");
    const home = read("client/src/pages/Home.tsx");
    const search = read("client/src/pages/SearchPage.tsx");
    const song = read("client/src/pages/SongPage.tsx");
    const conversion = read("client/src/pages/ConversionPage.tsx");

    expect(seo).toContain("canonical");
    expect(seo).toContain('"og:title"');
    expect(seo).toContain('"robots"');
    expect(home).toContain("trpc.catalog.keywords.useQuery");
    expect(home).toContain("workflowLinks.keyword(value)");
    expect(search).toContain("applySeo");
    expect(search).toContain("workflowLinks.search(query)");
    expect(song).toContain('"@type": "MusicRecording"');
    expect(song).toContain("workflowLinks.media(song.opaqueToken)");
    expect(conversion).toContain("noindex: true");
    expect(conversion).toContain("/api/youtube/info?d=");
  });

  it("keeps opaque catalog tokens wired through the authorized conversion flow", () => {
    const app = read("client/src/App.tsx");
    const search = read("client/src/pages/SearchPage.tsx");
    const song = read("client/src/pages/SongPage.tsx");
    const media = read("client/src/pages/MediaPage.tsx");
    const conversion = read("client/src/pages/ConversionPage.tsx");
    const flow = read("client/src/lib/flow.ts");
    const routers = read("server/routers.ts");

    expect(app).toContain('path="/search"');
    expect(app).toContain('path="/s/:slug"');
    expect(app).toContain('path="/media"');
    expect(app).toContain('path="/videos_dl"');
    expect(search).toContain("navigate(workflowLinks.search(query))");
    expect(song).toContain("workflowLinks.media(song.opaqueToken)");
    expect(media).toContain("workflowLinks.conversion(media.opaqueToken)");
    expect(flow).toContain("/videos_dl?d=");
    expect(conversion).toContain("startConversion.mutateAsync({ token, format, quality: selectedQuality })");
    expect(routers).toContain("startConversion: publicProcedure");
    expect(routers).toContain("token: z.string().min(8).max(128)");
  });
});
