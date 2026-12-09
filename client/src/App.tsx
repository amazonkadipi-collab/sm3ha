import { REFERENCE_LOGO } from "@shared/referenceLogo";
import { Toaster } from "@/components/ui/sonner";
import React from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
const NotFound = React.lazy(() => import("@/pages/NotFound"));
const Home = React.lazy(() => import("@/pages/Home"));
const SearchPage = React.lazy(() => import("@/pages/SearchPage"));
const SongPage = React.lazy(() => import("@/pages/SongPage"));
const KeywordPage = React.lazy(() => import("@/pages/KeywordPage"));
const MediaPage = React.lazy(() => import("@/pages/MediaPage"));
const ConversionPage = React.lazy(() => import("@/pages/ConversionPage"));
const TrendingPage = React.lazy(() => import("@/pages/TrendingPage"));
const LegalPage = React.lazy(() => import("@/pages/LegalPage"));
const AdminPage = React.lazy(() => import("@/pages/AdminPage"));
const LoginPage = React.lazy(() => import("@/pages/LoginPage"));
const ArtistPage = React.lazy(() => import("@/pages/ArtistPage"));
const ArtistsPage = React.lazy(() => import("@/pages/ArtistsPage"));
const AlbumsPage = React.lazy(() => import("@/pages/AlbumsPage"));
const AlbumPage = React.lazy(() => import("@/pages/AlbumPage"));
import { Route, Switch, Link } from "wouter";
import ErrorBoundary from "./components/ErrorBoundary";
import { ThemeProvider } from "./contexts/ThemeContext";
import { useAuth } from "./_core/hooks/useAuth";

function AdBanner() {
  React.useEffect(() => {
    try {
      ((window as Window & { adsbygoogle?: unknown[] }).adsbygoogle =
        (window as Window & { adsbygoogle?: unknown[] }).adsbygoogle || []).push({});
    } catch {
      // AdSense may be unavailable while the account/site is under review.
    }
  }, []);

  return (
    <div className="mx-auto w-full max-w-6xl px-5 py-4" dir="ltr" aria-label="إعلان">
      <ins
        className="adsbygoogle"
        style={{ display: "block" }}
        data-ad-client="ca-pub-9105855254430799"
        data-ad-slot="7023973222"
        data-ad-format="auto"
        data-full-width-responsive="true"
      />
    </div>
  );
}

function AuthHeader() {
  const { user, loading, logout } = useAuth();
  if (loading) return null;
  return user ? <button type="button" onClick={() => void logout()} className="reference-top-link">خروج</button> : <Link href="/login" className="reference-top-link">دخول</Link>;
}

export function PublicLayout({ children }: { children: React.ReactNode }) {
  return <div className="sm3ha-shell min-h-screen flex flex-col">
    <header className="reference-top-header shrink-0" dir="rtl">
      <div className="reference-top-header-inner">
        <Link href="/" className="reference-top-logo" aria-label="سمعها - الرئيسية"><img className="reference-logo-image reference-logo-header" src={REFERENCE_LOGO} alt="سمعها" /></Link>
        <nav className="reference-top-nav" aria-label="التنقل الرئيسي">
          <Link href="/" className="reference-top-link">الرئيسية</Link>
          <Link href="/trending" className="reference-top-link">جديد البحث</Link>
        </nav>
      </div>
    </header>
    <main className="flex-1">
      {children}
    </main>
    <AdBanner />
    <footer className="reference-footer shrink-0" dir="rtl">
      <div className="reference-footer-card">
        <nav aria-label="روابط الموقع">
          <Link href="/dmca">DMCA</Link><span> - </span><Link href="/contact">اتصل بنا</Link><span> - </span><Link href="/">سمعها</Link>
        </nav>
        <p>Powered By Sm3ha © {new Date().getFullYear()}</p>
      </div>
    </footer>
  </div>;
}

function Router() { return <PublicLayout><React.Suspense fallback={<div role="status" aria-live="polite" className="mx-auto max-w-6xl px-5 py-12 text-center text-sm text-[#81768f]">جاري التحميل...</div>}><Switch>
  <Route path="/" component={Home} />
  <Route path="/search" component={SearchPage} />
  <Route path="/s/:slug" component={KeywordPage} />
  <Route path="/song/:slug" component={SongPage} />
  <Route path="/artists" component={ArtistsPage} />
  <Route path="/artists/:slug" component={ArtistPage} />
  <Route path="/albums" component={AlbumsPage} />
  <Route path="/album/:slug" component={AlbumPage} />
  <Route path="/media" component={MediaPage} />
  <Route path="/videos_dl" component={ConversionPage} />
  <Route path="/trending" component={TrendingPage} />
  <Route path="/privacy" component={() => <LegalPage kind="privacy" />} />
  <Route path="/terms" component={() => <LegalPage kind="terms" />} />
  <Route path="/dmca" component={() => <LegalPage kind="dmca" />} />
  <Route path="/contact" component={() => <LegalPage kind="contact" />} />
  <Route path="/login" component={LoginPage} />
  <Route path="/admin" component={AdminPage} />
  <Route component={NotFound} />
</Switch></React.Suspense></PublicLayout>; }

export default function App() {
  return <ErrorBoundary><ThemeProvider defaultTheme="light" switchable><TooltipProvider><Toaster /><Router /></TooltipProvider></ThemeProvider></ErrorBoundary>;
}
