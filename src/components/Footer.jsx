import { Link } from "react-router-dom";

export default function Footer() {
  return (
    <footer className="border-t border-base-200 py-8 px-6">
      <div className="max-w-4xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-4 text-sm text-base-400">
        <p>&copy; {new Date().getFullYear()} Ed Krystosik</p>
        <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 sm:flex-nowrap sm:justify-start">
          <a
            href="https://auditynow.com/audity-teams"
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-brand-500 transition-colors"
          >
            Audity Now
          </a>
          <a
            href="https://www.skool.com/my-agent-academy-4999/classroom/2ad52981"
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-brand-500 transition-colors"
          >
            Community
          </a>
          <Link to="/privacy" className="hover:text-brand-500 transition-colors">
            Privacy
          </Link>
          <Link to="/terms" className="hover:text-brand-500 transition-colors">
            Terms
          </Link>
          <Link to="/sitemap" className="hover:text-brand-500 transition-colors">
            Sitemap
          </Link>
          <a href="/sitemap.xml" className="hover:text-brand-500 transition-colors">
            sitemap.xml
          </a>
        </div>
        <p className="font-mono text-xs">Reno, NV — Near Lake Tahoe & the Bay Area</p>
      </div>
    </footer>
  );
}
