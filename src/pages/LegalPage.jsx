import { useEffect } from "react";
import { motion } from "framer-motion";
import { marked } from "marked";
import privacyMd from "../../content/privacy.md?raw";
import termsMd from "../../content/terms.md?raw";

const PAGES = {
  privacy: { title: "Privacy Policy", markdown: privacyMd },
  terms: { title: "Terms of Use", markdown: termsMd },
};

const DEFAULT_TITLE = "Ed Krystosik — CAIO, Founder, Builder";
const DEFAULT_DESCRIPTION =
  "Ed Krystosik — CAIO at RAC/AI, co-founder of Audity, the operating system for boutique AI consulting firms.";

export default function LegalPage({ page }) {
  const { title, markdown } = PAGES[page];

  useEffect(() => {
    document.title = `${title} | Ed Krystosik`;
    const metaDesc = document.querySelector('meta[name="description"]');
    if (metaDesc) {
      metaDesc.setAttribute(
        "content",
        `${title} for edkrystosik.com, the personal website of Ed Krystosik.`
      );
    }
    return () => {
      document.title = DEFAULT_TITLE;
      const metaDesc = document.querySelector('meta[name="description"]');
      if (metaDesc) metaDesc.setAttribute("content", DEFAULT_DESCRIPTION);
    };
  }, [title]);

  // Content is authored by Ed and bundled at build time (not user-generated)
  const contentHtml = { __html: marked.parse(markdown) };

  return (
    <section className="pt-32 pb-24 px-6 min-h-screen">
      <div className="max-w-3xl mx-auto">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5 }}
        >
          <div
            className="prose prose-lg max-w-none
              [&_h1]:text-3xl [&_h1]:md:text-4xl [&_h1]:font-bold [&_h1]:text-base-900 [&_h1]:mb-3
              [&_p]:text-base-600 [&_p]:leading-relaxed [&_p]:mb-5
              [&_a]:text-brand-500 [&_a]:underline [&_a:hover]:text-brand-600
              [&_h2]:text-xl [&_h2]:font-bold [&_h2]:text-base-900 [&_h2]:mt-10 [&_h2]:mb-3"
            dangerouslySetInnerHTML={contentHtml}
          />
        </motion.div>
      </div>
    </section>
  );
}
