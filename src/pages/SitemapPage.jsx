import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

// HTML sitemap. Same list as /sitemap.xml (server.js STATIC_PAGES plus every note).
const PAGES = [
  { path: "/", title: "Home" },
  { path: "/notes", title: "Notes" },
  { path: "/privacy", title: "Privacy Policy" },
  { path: "/terms", title: "Terms of Use" },
  { path: "/sitemap", title: "Sitemap" },
];

export default function SitemapPage() {
  const [notes, setNotes] = useState([]);

  useEffect(() => {
    fetch("/api/notes")
      .then((r) => r.json())
      .then(setNotes)
      .catch(() => setNotes([]));
  }, []);

  useEffect(() => {
    document.title = "Sitemap | Ed Krystosik";
    return () => {
      document.title = "Ed Krystosik — CAIO, Founder, Builder";
    };
  }, []);

  const linkClass = "text-brand-500 underline hover:text-brand-600";

  return (
    <section className="pt-32 pb-24 px-6 min-h-screen">
      <div className="max-w-3xl mx-auto">
        <h1 className="text-3xl md:text-4xl font-bold text-base-900 mb-3">Sitemap</h1>
        <p className="text-base-600 mb-10">
          Every page on edkrystosik.com. Also available as{" "}
          <a href="/sitemap.xml" className={linkClass}>
            sitemap.xml
          </a>
          .
        </p>
        <h2 className="text-xl font-bold text-base-900 mb-3">Pages</h2>
        <ul className="space-y-2 mb-10">
          {PAGES.map((p) => (
            <li key={p.path}>
              <Link to={p.path} className={linkClass}>
                {p.title}
              </Link>
            </li>
          ))}
        </ul>
        {notes.length > 0 && (
          <>
            <h2 className="text-xl font-bold text-base-900 mb-3">Notes</h2>
            <ul className="space-y-2">
              {notes.map((n) => (
                <li key={n.slug}>
                  <Link to={`/notes/${n.slug}`} className={linkClass}>
                    {n.title}
                  </Link>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </section>
  );
}
