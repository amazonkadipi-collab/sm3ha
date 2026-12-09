import express from "express";
import { timingSafeEqual } from "node:crypto";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerStorageProxy } from "./_core/storageProxy";
import { appRouter } from "./routers";
import { createContext } from "./_core/context";
import { makeSlug } from "./catalog";
import { COOKIE_NAME } from "@shared/const";
import { ENV } from "./_core/env";
import { countIndexableKeywords, listSitemapKeywords, countIndexableSongs, listSitemapSongs, countSitemapArtists, listSitemapArtists, countSitemapAlbums, listSitemapAlbums } from "./supabase";
import { getRapidYouTubeInfo, MediaProviderError, normalizeVideoId } from "./rapidapi-youtube";
import { findSongByToken } from "./db";
import { runYouTubeAutoImport } from "./youtube-auto-import";

const PUBLIC_ORIGIN = "https://sm3ha.online";
const xmlEscape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;").replace(/'/g, "&apos;");
const getOrigin = (_req: express.Request) => PUBLIC_ORIGIN;

export function createApp() {
  const app = express();
  const requestWindow = new Map<string, { count: number; resetAt: number }>();
  const adminLoginWindow = new Map<string, { count: number; resetAt: number }>();

  const allowRequest = (window: Map<string, { count: number; resetAt: number }>, key: string, limit: number, windowMs: number) => {
    const now = Date.now();
    const current = window.get(key);
    const entry = !current || current.resetAt <= now ? { count: 0, resetAt: now + windowMs } : current;
    entry.count += 1;
    window.set(key, entry);
    if (window.size > 10_000) window.forEach((storedEntry, storedKey) => { if (storedEntry.resetAt <= now) window.delete(storedKey); });
    return entry.count <= limit;
  };

  app.use((req, res, next) => {
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self' ws: wss: https:; frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()" );
    const forwardedProto = req.headers["x-forwarded-proto"];
    const secureRequest = req.protocol === "https" || (typeof forwardedProto === "string" && forwardedProto.split(",")[0].trim().toLowerCase() === "https");
    const originalCookie = res.cookie.bind(res);
    res.cookie = ((name: string, value: unknown, options: any = {}) => {
      if (name === COOKIE_NAME) return originalCookie(name, value, { ...options, sameSite: "lax", secure: secureRequest });
      return originalCookie(name, value, options);
    }) as typeof res.cookie;
    if (req.path.startsWith("/api/")) {
      const key = req.ip || "anonymous";
      if (!allowRequest(requestWindow, key, 120, 60_000)) return res.status(429).json({ error: "Too many requests" });
    }
    next();
  });

  app.use(express.json({ limit: "2mb" }));
  app.use(express.urlencoded({ limit: "1mb", extended: true }));
  
  // Vercel Cron invokes this through the bundled catch-all function. Keeping the
  // handler in the Express bundle avoids Node ESM import failures from a separate
  // unbundled TypeScript serverless entrypoint.
  app.all("/api/cron/youtube-auto", async (req, res) => {
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
    if (req.method !== "GET" && req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed" });
    }
    const secret = process.env.CRON_SECRET?.trim();
    if (!secret) return res.status(503).json({ error: "CRON_SECRET is not configured" });
    const expected = Buffer.from(`Bearer ${secret}`);
    const supplied = Buffer.from(String(req.headers.authorization ?? ""));
    const authorized = expected.length === supplied.length && timingSafeEqual(expected, supplied);
    if (!authorized) return res.status(401).json({ error: "Unauthorized" });

    try {
      const result = await runYouTubeAutoImport();
      const safeFailures = (result.failures ?? []).map((failure) =>
        failure.replace(/([?&]key=)[^&\\s]+/gi, "$1[REDACTED]").slice(0, 240)
      );
      console.info("[YouTube auto-import] completed", {
        status: result.status, queries: result.queries, scanned: result.scanned,
        newRows: result.newRows, accepted: result.accepted, duplicates: result.duplicates,
        failures: safeFailures,
      });
      return res.status(result.status === "failed" || result.status === "not_configured" ? 502 : 200).json(result);
    } catch (error) {
      console.error("[YouTube auto-import] failed:", error);
      return res.status(500).json({ error: error instanceof Error ? error.message : "Auto-import failed" });
    }
  });


  // Canonical search flow: turn /search?q=... into the indexable keyword route.
  app.get("/search", (req, res, next) => {
    const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (!query) return next();
    const slug = makeSlug(query);
    if (!slug || slug === "song") return next();
    return res.redirect(301, `/s/${encodeURIComponent(slug)}`);
  });

  app.get("/favicon.ico", (_req, res) => {
    res.type("image/svg+xml").send(`<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#756590"/><path d="M38 14v24.2a9.5 9.5 0 1 1-6-8.8V20l18-5v18.2a9.5 9.5 0 1 1-6-8.8V14H38z" fill="white"/></svg>`);
  });

  app.get("/robots.txt", (req, res) => {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.type("text/plain").send(`User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nDisallow: /media\nSitemap: ${getOrigin(req)}/sitemap.xml\n`);
  });

  app.get("/sitemap.xml", async (req, res) => {
    const origin = getOrigin(req);
    const pageSize = 1000;
    const [keywords, songs, artists, albums] = await Promise.all([
      countIndexableKeywords(), countIndexableSongs(), countSitemapArtists(), countSitemapAlbums()
    ]);
    const groups = [
      { name: "static", count: 4 },
      { name: "keywords", count: keywords },
      { name: "songs", count: songs },
      { name: "artists", count: artists },
      { name: "albums", count: albums },
    ].filter(group => group.count > 0);
    const entries = groups.flatMap(group => {
      const pages = Math.ceil(group.count / pageSize);
      return Array.from({ length: pages }, (_, i) => {
        const suffix = pages === 1 ? "" : `-${i + 1}`;
        return `<sitemap><loc>${xmlEscape(`${origin}/sitemap-${group.name}${suffix}.xml`)}</loc></sitemap>`;
      });
    }).join("");
    return res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries}</sitemapindex>`);
  });

  const sendEntitySitemap = async (req: express.Request, res: express.Response, kind: "keywords" | "songs" | "artists" | "albums") => {
    const page = req.params.page ? Number(req.params.page) : 1;
    if (!Number.isInteger(page) || page < 1) return res.status(404).type("text/plain").send("Not found");
    const origin = getOrigin(req);
    const offset = (page - 1) * 1000;
    const rows = kind === "keywords"
      ? await listSitemapKeywords(offset, 1000)
      : kind === "songs"
        ? await listSitemapSongs(offset, 1000)
        : kind === "artists"
          ? await listSitemapArtists(offset, 1000)
          : await listSitemapAlbums(offset, 1000);
    if (!rows.length) return res.status(404).type("text/plain").send("Not found");
    const prefix = kind === "keywords" ? "/s/" : kind === "songs" ? "/song/" : kind === "artists" ? "/artists/" : "/album/";
    const body = rows.map((row: any) => {
      const lastmod = row.updated_at ?? row.created_at;
      const mod = lastmod ? `<lastmod>${new Date(lastmod).toISOString()}</lastmod>` : "";
      return `<url><loc>${xmlEscape(`${origin}${prefix}${encodeURIComponent(row.slug)}`)}</loc>${mod}</url>`;
    }).join("");
    return res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${body}</urlset>`);
  };

  app.get("/sitemap-static.xml", (req, res) => {
    const origin = getOrigin(req);
    const urls = ["/", "/artists", "/albums", "/trending"];
    const body = urls.map(path => `<url><loc>${xmlEscape(`${origin}${path}`)}</loc></url>`).join("");
    return res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${body}</urlset>`);
  });

  app.get("/sitemap-keywords.xml", (req, res) => sendEntitySitemap(req, res, "keywords"));
  app.get("/sitemap-keywords-:page.xml", (req, res) => sendEntitySitemap(req, res, "keywords"));
  app.get("/sitemap-songs.xml", (req, res) => sendEntitySitemap(req, res, "songs"));
  app.get("/sitemap-songs-:page.xml", (req, res) => sendEntitySitemap(req, res, "songs"));
  app.get("/sitemap-artists.xml", (req, res) => sendEntitySitemap(req, res, "artists"));
  app.get("/sitemap-artists-:page.xml", (req, res) => sendEntitySitemap(req, res, "artists"));
  app.get("/sitemap-albums.xml", (req, res) => sendEntitySitemap(req, res, "albums"));
  app.get("/sitemap-albums-:page.xml", (req, res) => sendEntitySitemap(req, res, "albums"));

  // Workflow endpoints must not be indexed as content pages.
  app.get("/media", (_req, res, next) => { res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive"); next(); });
  app.get("/videos_dl", (_req, res, next) => { res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive"); next(); });

  // Server-side RapidAPI proxy. The RapidAPI secret never reaches the browser.
  app.get("/api/youtube/info", async (req, res) => {
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
    const token = typeof req.query.d === "string" ? req.query.d.trim() : "";
    const legacyVideoId = normalizeVideoId(typeof req.query.v === "string" ? req.query.v : "");

    if (token) {
      const song = await findSongByToken(token);
      if (!song) return res.status(404).json({ error: "Media token not found" });

      const videoId = song.providerVideoId;
      const youtubeUrl = song.providerUrl || `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
      const thumbnail = song.thumbnailUrl || `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`;

      // Metadata-only catalog rows must never pretend that a download provider is available.
      // A real download is exposed only when the catalog explicitly marks the item licensed.
      const directSource = typeof song.providerUrl === "string" && /^https:\/\//i.test(song.providerUrl) &&
        !/^(?:https?:\/\/)?(?:www\.)?(?:youtube\.com|youtu\.be)\//i.test(song.providerUrl);
      const authorizedDownload = Boolean(
        ENV.cloudConvertApiKey &&
        directSource &&
        song.rightsStatus === "licensed"
      );

      if (!authorizedDownload) {
        return res.json({
          videoId,
          url: youtubeUrl,
          title: song.title,
          thumbnail,
          durationSeconds: Number(song.durationSeconds || 0),
          audio: [],
          video: [],
          authorizedDownload: false,
          downloadAvailable: false,
          message: song.rightsStatus === "metadata_only"
            ? "Download is not available for this catalog item."
            : "Download provider is not currently authorized for this item.",
        });
      }

      if (directSource) {
        return res.json({
          videoId,
          url: youtubeUrl,
          title: song.title,
          thumbnail,
          durationSeconds: Number(song.durationSeconds || 0),
          audio: [
            { url: "/api/youtube/download", format: "mp3", quality: "128" },
            { url: "/api/youtube/download", format: "mp3", quality: "192" },
            { url: "/api/youtube/download", format: "mp3", quality: "320" },
          ],
          video: [
            { url: "/api/youtube/download", format: "mp4", quality: "360p" },
            { url: "/api/youtube/download", format: "mp4", quality: "720p" },
          ],
          authorizedDownload: true,
          downloadAvailable: true,
        });
      }

      try {
        const info = await getRapidYouTubeInfo(videoId);
        return res.json({ ...info, authorizedDownload: false, downloadAvailable: false });
      } catch (error) {
        const status = error instanceof MediaProviderError ? error.status : 502;
        return res.status(status).json({
          error: error instanceof Error ? error.message : "Media provider request failed",
        });
      }
    }

    if (!legacyVideoId) return res.status(400).json({ error: "Invalid video source" });
    if (!ENV.rapidApiKey) return res.status(503).json({ error: "Media provider is not configured" });

    try {
      const info = await getRapidYouTubeInfo(legacyVideoId);
      return res.json({ ...info, authorizedDownload: false, downloadAvailable: false });
    } catch (error) {
      const status = error instanceof MediaProviderError ? error.status : 502;
      return res.status(status).json({
        error: error instanceof Error ? error.message : "Media provider request failed",
      });
    }
  });

  // Media bytes must never pass through the Vercel function. Authorized downloads now use
  // the async CloudConvert flow and return a temporary external export URL to the browser.
  app.get("/api/youtube/download", (_req, res) => {
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
    return res.status(410).json({
      error: "Direct media proxying has been disabled. Use the authorized conversion flow.",
    });
  });

  app.get("/api/youtube/stream", (_req, res) => {
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
    return res.status(410).json({
      error: "Media streaming through this server has been disabled.",
    });
  });

  registerStorageProxy(app);
  app.use("/api/trpc", (req, res, next) => {
    if (req.method === "POST" && req.url.includes("adminLogin")) {
      const key = req.ip || "anonymous";
      if (!allowRequest(adminLoginWindow, key, 5, 15 * 60_000)) return res.status(429).json({ error: "Too many login attempts" });
    }
    next();
  }, createExpressMiddleware({ router: appRouter, createContext }));

  app.get("/admin", (_req, res, next) => { res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive"); next(); });


  return app;
}
