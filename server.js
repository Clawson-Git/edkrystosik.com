import express from "express";
import cors from "cors";
import compression from "compression";
import helmet from "helmet";
import { marked } from "marked";
import Database from "better-sqlite3";
import crypto from "crypto";
import fs from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3001;
const API_KEY = process.env.NOTES_API_KEY;

if (!API_KEY) {
  console.error("NOTES_API_KEY environment variable is required");
  process.exit(1);
}

app.disable("x-powered-by");
app.set("etag", "strong");

// --- Database setup ---

const dbPath = join(process.env.DATA_DIR || __dirname, "notes.db");
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    slug TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    date TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    summary TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

// Clicks on the short links (/go/...): one total per link per day, nothing else.
db.exec(`
  CREATE TABLE IF NOT EXISTS go_clicks (
    day TEXT NOT NULL,
    link TEXT NOT NULL,
    clicks INTEGER NOT NULL DEFAULT 0,
    robots INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, link)
  )
`);

// --- Read the built index.html once at startup ---

const indexHtmlPath = join(__dirname, "dist", "index.html");
let INDEX_HTML_TEMPLATE = "";
try {
  INDEX_HTML_TEMPLATE = fs.readFileSync(indexHtmlPath, "utf-8");
} catch {
  console.warn("dist/index.html not found - meta injection disabled until build");
}

// --- Server render of the React pages ---
// The built server bundle (pnpm build writes dist-server/entry-server.js) draws
// a page into HTML. The HTML goes inside #root, so a reader that runs no
// script gets the full text. The browser then attaches React to that HTML.
// If the bundle or a package it needs does not load, or a render fails, the page
// falls back to the empty #root it had before, which the browser fills as it always did.
//
// Loading these packages takes seconds on the site machine, which stops when idle.
// So the server listens first, and /go/ links are answered without them. The load
// starts at the first visit of a page that is not saved yet (see "Saved pages"), not
// on a timer after the start: it holds the server for as long as it takes, and a /go/
// click or a health check in that time would have to wait.

let renderApp = null;
let serverPurify = null;
let rendererLoad = null;

async function loadRenderer() {
  try {
    const { render } = await import("./dist-server/entry-server.js");
    // DOMPurify needs a DOM; jsdom gives it one on the server. Same settings as the browser.
    const { JSDOM } = await import("jsdom");
    const { default: createDOMPurify } = await import("dompurify");
    serverPurify = createDOMPurify(new JSDOM("").window);
    renderApp = render;
    void drawMissingPages();
  } catch (err) {
    console.warn("server render is off, pages are drawn in the browser only:", err.message);
  }
}

// Loads once; every caller waits for the same load. It never rejects.
function rendererReady() {
  rendererLoad ??= loadRenderer();
  return rendererLoad;
}

// Runs before a page route. A saved page is sent at once; without one the visit waits
// for the renderer. The route reads its data after this, so a note that changes
// during the load cannot leave an old page behind.
function pageReady(readPage) {
  return async (req, _res, next) => {
    const page = readPage(req);
    if (page && !renderApp && !keptPage(page.url, page.data)) await rendererReady();
    next();
  };
}

// --- Saved pages ---
// A drawn page is also saved as a file next to the database, so the first visit after
// the machine slept is answered without the renderer. The notes live in the database,
// not in the image, so the files are written here and not in the Docker build.
//
// The file name is a hash of everything the page is made from: this build, the year in
// the footer, the address and the data. After a deploy or a change to a note the name
// is a different one, so an old file is never sent. Without DATA_DIR nothing is saved.

const PAGES_DIR = process.env.DATA_DIR ? join(process.env.DATA_DIR, "pages") : null;
const PAGE_FILE = /^[0-9a-f]{64}\.(html|tmp)$/;
const DRAW_PAUSE_MS = 500;

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let buildHash = null;
function readBuildHash() {
  const files = ["server.js", "pnpm-lock.yaml", "dist/index.html", "dist-server/entry-server.js"];
  buildHash ??= sha256(
    [process.version, ...files.map((f) => sha256(fs.readFileSync(join(__dirname, f))))].join("\n")
  );
  return buildHash;
}

function pageFile(url, data) {
  const year = new Date().getFullYear();
  return join(PAGES_DIR, `${sha256(JSON.stringify([readBuildHash(), year, url, data]))}.html`);
}

// First line: hash of the rest, so a file that was cut off or damaged is not used.
function readSavedPage(url, data) {
  if (!PAGES_DIR) return null;
  try {
    const text = fs.readFileSync(pageFile(url, data), "utf-8");
    const drawn = text.slice(65);
    return text.slice(0, 65) === `${sha256(drawn)}\n` ? drawn : null;
  } catch {
    return null;
  }
}

let saveFailed = false;
function savePage(url, data, drawn) {
  if (!PAGES_DIR) return;
  try {
    const file = pageFile(url, data);
    const temp = file.replace(/html$/, "tmp");
    fs.mkdirSync(PAGES_DIR, { recursive: true });
    fs.writeFileSync(temp, `${sha256(drawn)}\n${drawn}`);
    fs.renameSync(temp, file);
  } catch (err) {
    if (!saveFailed) console.warn("pages are not saved, each start draws them again:", err.message);
    saveFailed = true;
  }
}

// Draws every page that has no good file yet, one at a time with a pause, so visitors
// and the health check get their turn. Then removes the files no page uses any more.
// Runs after the renderer has loaded and after every write to /api/notes.
let drawing = false;
async function drawMissingPages() {
  if (drawing || !PAGES_DIR) return;
  drawing = true;
  try {
    const checked = new Set(); // each file is tried once, also when it cannot be saved
    for (;;) {
      await pause(DRAW_PAUSE_MS);
      // Read again at each step: a note can change in the pause.
      const page = listDrawnPages().find((p) => {
        const file = pageFile(p.url, p.data);
        if (checked.has(file)) return false;
        checked.add(file);
        return !readSavedPage(p.url, p.data);
      });
      if (!page) break;
      drawPage(page.url, page.data);
    }
    const used = new Set(listDrawnPages().map((p) => pageFile(p.url, p.data)));
    for (const name of fs.readdirSync(PAGES_DIR)) {
      const file = join(PAGES_DIR, name);
      if (PAGE_FILE.test(name) && !used.has(file)) fs.unlinkSync(file);
    }
  } catch (err) {
    console.warn("saved pages are not complete:", err.message);
  } finally {
    drawing = false;
  }
}

// Every write to /api/notes calls this: forget the drawn pages, then draw the changed ones.
function notesChanged() {
  drawnPages.clear();
  if (PAGES_DIR) void rendererReady().then(drawMissingPages);
}

// --- Drawing a page ---

// Each page is drawn once and kept, because a draw costs time and memory.
// Only pages that exist get here, so the store holds one entry per page.
// Every write to /api/notes empties it.
const drawnPages = new Map();

function keptPage(url, data) {
  const kept = drawnPages.get(url) || readSavedPage(url, data);
  if (kept) drawnPages.set(url, kept);
  return kept;
}

// The rendered page inside #root plus the data the render used, so the browser
// starts from the same data. `data` is the notes list or one note.
function drawPage(url, data) {
  if (!renderApp) return null;
  try {
    const markup = renderApp(url, data, serverPurify);
    const json = JSON.stringify(data === undefined ? null : data)
      .replace(/</g, "\\u003c")
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
    const drawn = `<div id="root" data-ssr>${markup}</div><script type="application/json" id="ssr-data">${json}</script>`;
    drawnPages.set(url, drawn);
    savePage(url, data, drawn);
    return drawn;
  } catch (err) {
    console.error(`server render failed for ${url}:`, err);
    return null;
  }
}

function renderIntoRoot(html, url, data) {
  const drawn = keptPage(url, data) || drawPage(url, data);
  return drawn ? html.replace('<div id="root"></div>', () => drawn) : html;
}

// --- Links between notes ---
// content/note-links.json holds, per note, the words to link and the note they lead to.
// The links are added when a note is read, so the saved text and its dates stay as they
// are. Words that are missing, appear more than once or are linked already stay as they
// are, and so do words whose target note does not exist.

function loadNoteLinks() {
  try {
    return JSON.parse(fs.readFileSync(join(__dirname, "content", "note-links.json"), "utf-8"));
  } catch (err) {
    console.error("note-links.json not loaded, links between notes are off:", err.message);
    return {};
  }
}

const NOTE_LINKS = loadNoteLinks();
const noteExists = db.prepare("SELECT 1 FROM notes WHERE slug = ?");

function linkNotes(slug, content) {
  for (const { words, to } of Object.hasOwn(NOTE_LINKS, slug) ? NOTE_LINKS[slug] : []) {
    const at = content.indexOf(words);
    if (at < 0 || content.indexOf(words, at + 1) >= 0) continue;
    const end = at + words.length;
    const before = content.slice(0, at);
    const linked = content[at - 1] === "[" || before.lastIndexOf("<a ") > before.lastIndexOf("</a>");
    if (linked || !noteExists.get(to.replace("/notes/", ""))) continue;
    // An HTML link works in both kinds of saved notes, HTML and Markdown.
    content = `${before}<a href="${to}">${words}</a>${content.slice(end)}`;
  }
  return content;
}

// The data of the drawn pages. The page routes, the saved pages and the public API read it here.
function readNote(slug) {
  const row = db.prepare("SELECT * FROM notes WHERE slug = ?").get(slug);
  return row && { ...row, content: linkNotes(row.slug, row.content), tags: JSON.parse(row.tags) };
}

function readNotesList() {
  return db
    .prepare("SELECT id, slug, title, date, tags, summary FROM notes ORDER BY date DESC")
    .all()
    .map((row) => ({ ...row, tags: JSON.parse(row.tags) }));
}

const homePage = () => ({ url: "/", data: null });
const notesPage = () => ({ url: "/notes", data: { notes: readNotesList() } });
const notePage = (slug) => {
  const note = readNote(slug);
  return note ? { url: `/notes/${note.slug}`, data: { note } } : null;
};
const listDrawnPages = () => [
  homePage(),
  notesPage(),
  ...readNotesList().map((n) => notePage(n.slug)),
];

// --- Helpers ---

function escapeHtml(str) {
  if (!str) return "";
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function safeJsonLd(obj) {
  return JSON.stringify(obj).replace(/</g, "\\u003c");
}

const DEFAULT_OG_IMAGE = "https://edkrystosik.com/og-image.png";

function injectMeta(html, meta) {
  html = html.replace(
    /<title>[^<]*<\/title>/,
    () => `<title>${escapeHtml(meta.title)}</title>`
  );

  html = html.replace(
    /<meta name="description" content="[^"]*"\s*\/?>/,
    () => `<meta name="description" content="${escapeHtml(meta.description)}" />`
  );

  const tags = [];

  if (meta.canonical) {
    tags.push(`<link rel="canonical" href="${escapeHtml(meta.canonical)}" />`);
  }

  if (meta.robots) {
    tags.push(`<meta name="robots" content="${escapeHtml(meta.robots)}" />`);
  }

  // Open Graph
  if (meta.ogTitle) {
    tags.push(`<meta property="og:title" content="${escapeHtml(meta.ogTitle)}" />`);
  }
  if (meta.ogDescription) {
    tags.push(`<meta property="og:description" content="${escapeHtml(meta.ogDescription)}" />`);
  }
  if (meta.ogUrl) {
    tags.push(`<meta property="og:url" content="${escapeHtml(meta.ogUrl)}" />`);
  }
  if (meta.ogType) {
    tags.push(`<meta property="og:type" content="${escapeHtml(meta.ogType)}" />`);
  }
  const ogImage = meta.ogImage || DEFAULT_OG_IMAGE;
  tags.push(`<meta property="og:image" content="${escapeHtml(ogImage)}" />`);
  tags.push(`<meta property="og:image:width" content="1200" />`);
  tags.push(`<meta property="og:image:height" content="630" />`);
  tags.push(`<meta property="og:image:alt" content="${escapeHtml(meta.ogTitle || meta.title || "Ed Krystosik")}" />`);
  tags.push(`<meta property="og:site_name" content="Ed Krystosik" />`);

  // Twitter Card
  tags.push(`<meta name="twitter:card" content="summary_large_image" />`);
  if (meta.ogTitle) {
    tags.push(`<meta name="twitter:title" content="${escapeHtml(meta.ogTitle)}" />`);
  }
  if (meta.ogDescription) {
    tags.push(`<meta name="twitter:description" content="${escapeHtml(meta.ogDescription)}" />`);
  }
  tags.push(`<meta name="twitter:image" content="${escapeHtml(ogImage)}" />`);

  if (meta.jsonLd) {
    tags.push(`<script type="application/ld+json">${safeJsonLd(meta.jsonLd)}</script>`);
  }

  if (tags.length > 0) {
    html = html.replace("</head>", () => `    ${tags.join("\n    ")}\n  </head>`);
  }

  return html;
}

function renderNotFound() {
  if (!INDEX_HTML_TEMPLATE) return "<!doctype html><title>404</title><h1>Not found</h1>";
  return injectMeta(INDEX_HTML_TEMPLATE, {
    title: "404 — Not found | Ed Krystosik",
    description: "The page you were looking for does not exist.",
    robots: "noindex, follow",
    ogTitle: "404 — Not found",
    ogDescription: "The page you were looking for does not exist.",
    ogType: "website",
  });
}

// --- Agent-readiness: shared business facts (read-only MCP/A2A answer from these) ---

const SITE_FACTS = {
  overview:
    "Ed Krystosik — builder, founder, and hands-on operator at the intersection of " +
    "AI, biotech, and business strategy. CAIO at RAC/AI, co-founder of Audity, " +
    "co-founder of Artana Bio, and Finance Director at the Med13 Foundation. " +
    "Based in Reno, NV.",
  ventures: [
    {
      id: "audity",
      name: "Audity",
      role: "Co-Founder",
      description:
        "The operating system for boutique AI consulting firms (3-25 people) running " +
        "multi-seat client work. Removes the capacity ceiling that caps most firms at " +
        "6-8 audits a year. 60%+ time saved. $397/seat/mo, multi-seat.",
      url: "https://auditynow.com/audity-teams",
    },
    {
      id: "rac-ai",
      name: "RAC/AI",
      role: "CAIO",
      description:
        "AI transformation consulting and advisory for established mid-market " +
        "businesses. Hands-on audits, implementation roadmaps, execution partnership. " +
        "Advisor, not vendor. Engagements typically $15K-$50K.",
      url: "https://racprojects.ai/",
    },
    {
      id: "artana-bio",
      name: "Artana Bio",
      role: "Co-Founder",
      description:
        "Early-stage biotechnology venture at the frontier of precision medicine.",
      url: "https://edkrystosik.com/#ventures",
    },
    {
      id: "med13",
      name: "Med13 Foundation",
      role: "Finance Director",
      description:
        "Nonprofit advancing medical research; Ed leads financial operations and strategy.",
      url: "https://edkrystosik.com/#ventures",
    },
  ],
  contact: "DM Ed on LinkedIn: https://www.linkedin.com/in/ed-krystosik/",
};

const LINK_HEADER = [
  '</llms.txt>; rel="describedby"; type="text/markdown"',
  '</index.md>; rel="alternate"; type="text/markdown"',
  '</.well-known/api-catalog>; rel="api-catalog"; type="application/linkset+json"',
  '</.well-known/mcp/server-card.json>; rel="service-desc"; type="application/json"',
  '</.well-known/agent-card.json>; rel="service-desc"; type="application/json"',
  '</.well-known/agent-skills/index.json>; rel="https://schemas.agentskills.io/discovery"; type="application/json"',
  '</auth.md>; rel="author"; type="text/markdown"',
  '</sitemap.xml>; rel="sitemap"; type="application/xml"',
].join(", ");

// --- Middleware ---

// 1. Apex host redirect (www -> apex). Done before anything else so cached hits still get 301'd.
app.use((req, res, next) => {
  const host = req.headers.host || "";
  if (host.toLowerCase().startsWith("www.")) {
    const target = `https://${host.slice(4)}${req.originalUrl}`;
    return res.redirect(301, target);
  }
  next();
});

// 1b. RFC 8288 Link header advertising the agent-readiness discovery surface.
// Emitted site-wide so any GET/HEAD surfaces the discovery resources.
app.use((_req, res, next) => {
  res.setHeader("Link", LINK_HEADER);
  next();
});

// 2. Security headers, with a browser policy (CSP): scripts only from this
// site, styles from this site and Google Fonts, fonts from Google Fonts,
// images from this site, data: and https (notes may show outside images).
// The JSON-LD block is data, not script, so the policy does not touch it.
// A page that needs a new outside source must add it here first.
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com"],
        imgSrc: ["'self'", "data:", "https:"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: [],
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);

// 3. Compression for HTML/JSON/JS/CSS. Skips already-compressed binaries.
app.use(compression());

// 4. Cross-origin reads only. Other sites may GET the public pages, notes and
// discovery files from a browser; they get no CORS headers for a write
// (POST, PUT, DELETE) or its preflight.
const corsForReads = cors({ methods: ["GET", "HEAD"] });
app.use((req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD") return corsForReads(req, res, next);
  next();
});

// 5. Limit on writes (every method other than GET, HEAD, OPTIONS), counted
// before the body is read: per client address and for all clients together,
// in one-minute windows. Kept in memory: the site runs on one machine.
const WRITE_WINDOW_MS = 60 * 1000;
const WRITE_LIMIT_PER_CLIENT = 30;
const WRITE_LIMIT_ALL = 600;
const WRITE_CLIENTS_MAX = 10000;
const writeCounts = new Map();
let writeWindowStart = Date.now();
let writeTotal = 0;

function clientAddress(req) {
  // Fly's proxy sets Fly-Client-IP; without it (local run) use the socket.
  const fly = req.headers["fly-client-ip"];
  if (typeof fly === "string" && fly.length > 0 && fly.length <= 45) return fly;
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

app.use((req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
  const now = Date.now();
  if (now - writeWindowStart >= WRITE_WINDOW_MS) {
    writeCounts.clear();
    writeTotal = 0;
    writeWindowStart = now;
  }
  const key = clientAddress(req);
  const seen = writeCounts.get(key) || 0;
  const tableFull = seen === 0 && writeCounts.size >= WRITE_CLIENTS_MAX;
  if (seen >= WRITE_LIMIT_PER_CLIENT || writeTotal >= WRITE_LIMIT_ALL || tableFull) {
    const wait = Math.max(1, Math.ceil((writeWindowStart + WRITE_WINDOW_MS - now) / 1000));
    return res
      .status(429)
      .set("Retry-After", String(wait))
      .set("Cache-Control", "no-store")
      .json({ error: "Too many requests" });
  }
  writeCounts.set(key, seen + 1);
  writeTotal += 1;
  next();
});

app.use(express.json());

function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing authorization header" });
  }
  const token = header.slice(7);
  const tokenBuf = Buffer.from(token);
  const keyBuf = Buffer.from(API_KEY);
  if (tokenBuf.length !== keyBuf.length || !crypto.timingSafeEqual(tokenBuf, keyBuf)) {
    return res.status(403).json({ error: "Invalid API key" });
  }
  next();
}

// --- Public API routes ---

app.get("/api/notes", (_req, res) => {
  const notes = db
    .prepare(
      "SELECT id, slug, title, date, tags, summary FROM notes ORDER BY date DESC"
    )
    .all()
    .map((row) => ({ ...row, tags: JSON.parse(row.tags) }));
  res.json(notes);
});

app.get("/api/notes/:slug", (req, res) => {
  const note = readNote(req.params.slug.toLowerCase());
  if (!note) return res.status(404).json({ error: "Note not found" });
  res.json(note);
});

// --- Protected routes ---

app.post("/api/notes", requireAuth, (req, res) => {
  const { title, date, tags, summary, content, slug } = req.body || {};

  if (!title || !summary || !content) {
    return res
      .status(400)
      .json({ error: "title, summary, and content are required" });
  }

  const noteSlug =
    slug ||
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
  const id = crypto.randomUUID();
  const noteDate = date || new Date().toISOString().split("T")[0];
  const noteTags = JSON.stringify(tags || []);

  try {
    db.prepare(
      `INSERT INTO notes (id, slug, title, date, tags, summary, content)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(id, noteSlug, title, noteDate, noteTags, summary, content);
    notesChanged();

    const note = db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
    res.status(201).json({ ...note, tags: JSON.parse(note.tags) });
  } catch (err) {
    if (err.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return res
        .status(409)
        .json({ error: "A note with that slug already exists" });
    }
    throw err;
  }
});

app.put("/api/notes/:slug", requireAuth, (req, res) => {
  const slug = req.params.slug.toLowerCase();
  const existing = db.prepare("SELECT * FROM notes WHERE slug = ?").get(slug);
  if (!existing) return res.status(404).json({ error: "Note not found" });

  const { title, date, tags, summary, content } = req.body || {};
  db.prepare(
    `UPDATE notes SET
       title = coalesce(?, title),
       date = coalesce(?, date),
       tags = coalesce(?, tags),
       summary = coalesce(?, summary),
       content = coalesce(?, content),
       updated_at = datetime('now')
     WHERE slug = ?`
  ).run(
    title || null,
    date || null,
    tags ? JSON.stringify(tags) : null,
    summary || null,
    content || null,
    slug
  );
  notesChanged();

  const note = db.prepare("SELECT * FROM notes WHERE slug = ?").get(slug);
  res.json({ ...note, tags: JSON.parse(note.tags) });
});

app.delete("/api/notes/:slug", requireAuth, (req, res) => {
  const slug = req.params.slug.toLowerCase();
  const result = db.prepare("DELETE FROM notes WHERE slug = ?").run(slug);
  if (result.changes === 0)
    return res.status(404).json({ error: "Note not found" });
  notesChanged();
  res.json({ deleted: true });
});

// --- Agent-readiness: read-only MCP endpoint (JSON-RPC over HTTP) ---

const MCP_TOOLS = [
  {
    name: "get_overview",
    description:
      "Concise overview of who Ed Krystosik is, what he does, and how to make contact.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_ventures",
    description:
      "List the ventures Ed is involved in (Audity, RAC/AI, Artana Bio, Med13 Foundation) " +
      "with his role and a one-line description of each.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_contact",
    description: "Return the primary way to reach Ed (LinkedIn DM).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
];

function mcpCallTool(name) {
  switch (name) {
    case "get_overview":
      return SITE_FACTS.overview + " " + SITE_FACTS.contact;
    case "list_ventures":
      return SITE_FACTS.ventures
        .map((v) => `${v.name} (${v.role}): ${v.description} More: ${v.url}`)
        .join("\n");
    case "get_contact":
      return SITE_FACTS.contact;
    default:
      return null;
  }
}

// Echo and print plain values only: String() and JSON.stringify throw on a
// deeply nested value.
function readRpc(body) {
  const { id, method, params } = body || {};
  return {
    id: typeof id === "string" || typeof id === "number" ? id : null,
    method: typeof method === "string" ? method : undefined,
    hasMethod: Boolean(method),
    params,
  };
}

app.post("/api/mcp", (req, res) => {
  const { id, method, params } = readRpc(req.body);
  const reply = (result) => res.json({ jsonrpc: "2.0", id, result });
  const fail = (code, message) =>
    res.json({ jsonrpc: "2.0", id, error: { code, message } });

  if (method === "initialize") {
    return reply({
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "edkrystosik-com", version: "1.0.0" },
    });
  }
  if (method === "tools/list") {
    return reply({ tools: MCP_TOOLS });
  }
  if (method === "tools/call") {
    const name = params && typeof params.name === "string" ? params.name : undefined;
    const text = mcpCallTool(name);
    if (text === null) return fail(-32602, `Unknown tool: ${name}`);
    return reply({ content: [{ type: "text", text }] });
  }
  return fail(-32601, `Method not found: ${method}`);
});

// --- Agent-readiness: read-only A2A endpoint ---

app.post("/api/a2a", (req, res) => {
  const { id, method, hasMethod, params } = readRpc(req.body);
  if (hasMethod && method !== "message/send") {
    return res.json({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }

  // Pull the user's text from an A2A message/send envelope (best-effort).
  // `parts` must be a list: anything else gets a plain JSON-RPC error, not a crash.
  const rawParts = params && params.message && params.message.parts;
  if (rawParts != null && !Array.isArray(rawParts)) {
    return res.status(400).json({
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message: "Invalid params: message.parts must be a list" },
    });
  }
  const parts = rawParts || [];
  const userText = parts
    .map((p) => {
      if (typeof p === "string") return p;
      return p && typeof p.text === "string" ? p.text : "";
    })
    .join(" ")
    .toLowerCase();

  let answer;
  if (/venture|audity|rac|artana|med13|company|companies|building|work/.test(userText)) {
    answer =
      SITE_FACTS.ventures
        .map((v) => `${v.name} (${v.role}): ${v.description}`)
        .join("\n") +
      "\n" +
      SITE_FACTS.contact;
  } else if (/contact|reach|email|book|linkedin|get in touch/.test(userText)) {
    answer = SITE_FACTS.contact;
  } else {
    answer = SITE_FACTS.overview + " " + SITE_FACTS.contact;
  }

  const message = {
    role: "agent",
    parts: [{ kind: "text", text: answer }],
    messageId: crypto.randomUUID(),
    kind: "message",
  };

  // JSON-RPC envelope when called as RPC, bare message otherwise.
  if (method === "message/send") {
    return res.json({ jsonrpc: "2.0", id, result: message });
  }
  return res.json(message);
});

// --- Short links: /go/<name> ---
// Each name in content/go-links.json forwards to its one fixed target. Nothing
// from the request reaches the target. An unknown name gets the normal 404.
// To add a link: add a line to the file, run scripts/check-go-links.mjs, deploy.

const GO_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
// The Skool group has a new address. The old one forwards to it, so both stay allowed.
const GO_TARGET_STARTS = ["https://www.skool.com/ai-agent-consultants/", "https://www.skool.com/my-agent-academy-4999/"];

function loadGoLinks() {
  const links = new Map();
  try {
    const list = JSON.parse(fs.readFileSync(join(__dirname, "content", "go-links.json"), "utf-8"));
    for (const [name, target] of Object.entries(list)) {
      if (GO_NAME.test(name) && typeof target === "string" && GO_TARGET_STARTS.some((start) => target.startsWith(start))) {
        links.set(name, target);
      } else {
        console.error(`go-links.json: line skipped: ${name}`);
      }
    }
  } catch (err) {
    console.error("go-links.json not loaded, short links are off:", err.message);
  }
  return links;
}

const GO_LINKS = loadGoLinks();

// Link previews and crawlers open links too. The browser name is read here to
// put them in their own total, and is not kept. "Cubot" is a phone brand.
const ROBOT =
  /(?<!cu)bot|crawl|spider|slurp|preview|externalhit|meta-external|whatsapp|headless|curl|wget|python|axios|node|go-http|java\/|okhttp/i;

function isRobot(req) {
  const agent = req.headers["user-agent"];
  const purpose = req.headers["sec-purpose"] || req.headers.purpose || "";
  return !agent || ROBOT.test(agent) || /prefetch|preview/i.test(purpose);
}

// The day in Pacific Time, YYYY-MM-DD.
const goDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const addGoClick = db.prepare(`
  INSERT INTO go_clicks (day, link, clicks, robots) VALUES (?, ?, ?, ?)
  ON CONFLICT (day, link) DO UPDATE SET
    clicks = clicks + excluded.clicks,
    robots = robots + excluded.robots
`);

app.get("/go/:name", (req, res, next) => {
  const name = req.params.name.toLowerCase();
  const target = GO_LINKS.get(name);
  if (!target) return next();

  if (req.method === "GET") {
    try {
      const robot = isRobot(req);
      addGoClick.run(goDay.format(new Date()), name, robot ? 0 : 1, robot ? 1 : 0);
    } catch (err) {
      // A count that fails must not stop the visitor.
      console.error("go click not counted:", err.message);
    }
  }

  // The site-wide "no-referrer" on a forward would hide the first site from the
  // target. Without the header the browser does what it does on a direct link.
  res.removeHeader("Referrer-Policy");
  // no-store: every click comes here and is counted.
  res.set("Cache-Control", "no-store").redirect(302, target);
});

// The totals, for reading: numbers only. "days" holds the last 120 days with a
// click; "links" holds every link with its total since the start.
app.get("/api/go-clicks", (_req, res) => {
  const totals = new Map(
    db
      .prepare("SELECT link, SUM(clicks) AS clicks, SUM(robots) AS robots FROM go_clicks GROUP BY link")
      .all()
      .map((row) => [row.link, row])
  );
  const firstDay = goDay.format(new Date(Date.now() - 119 * 24 * 60 * 60 * 1000));
  res.set("Cache-Control", "no-store").json({
    timezone: "America/Los_Angeles",
    links: [...GO_LINKS.keys()].map((link) => ({
      link: `/go/${link}`,
      clicks: totals.get(link)?.clicks ?? 0,
      robots: totals.get(link)?.robots ?? 0,
    })),
    days: db
      .prepare("SELECT day, '/go/' || link AS link, clicks, robots FROM go_clicks WHERE day >= ? ORDER BY day DESC, link")
      .all(firstDay),
  });
});

// --- Sitemaps: /sitemap.xml and the HTML sitemap at /sitemap ---
// One list for both. Notes come from the database, so a new note shows up in
// both sitemaps as soon as it is published; add new static pages to STATIC_PAGES.

const STATIC_PAGES = [
  { path: "/", title: "Home", changefreq: "monthly", priority: "1.0" },
  { path: "/notes", title: "Notes", changefreq: "weekly", priority: "0.8" },
  { path: "/privacy", title: "Privacy Policy", changefreq: "yearly", priority: "0.3" },
  { path: "/terms", title: "Terms of Use", changefreq: "yearly", priority: "0.3" },
  { path: "/sitemap", title: "Sitemap", changefreq: "monthly", priority: "0.2" },
];

function listNotesForSitemap() {
  return db
    .prepare("SELECT slug, title, updated_at, date FROM notes ORDER BY date DESC")
    .all()
    .map((n) => ({
      path: `/notes/${encodeURIComponent(n.slug).replace(/%2F/g, "/")}`,
      title: n.title,
      lastmod: (n.updated_at || n.date || "").split("T")[0].split(" ")[0],
    }));
}

app.get("/sitemap.xml", (_req, res) => {
  const urlEntry = (path, extra) => `  <url>
    <loc>https://edkrystosik.com${path}</loc>${extra}
  </url>`;
  // The notes list changes when a note is added: it gets the date of the newest note.
  const newest = db.prepare("SELECT MAX(date) AS date FROM notes").get().date;
  const listDate = newest ? `\n    <lastmod>${newest.slice(0, 10)}</lastmod>` : "";
  const urls = [
    ...STATIC_PAGES.map((p) =>
      urlEntry(p.path, `${p.path === "/notes" ? listDate : ""}\n    <changefreq>${p.changefreq}</changefreq>\n    <priority>${p.priority}</priority>`)
    ),
    ...listNotesForSitemap().map((n) =>
      urlEntry(
        n.path,
        `${n.lastmod ? `\n    <lastmod>${n.lastmod}</lastmod>` : ""}\n    <changefreq>monthly</changefreq>\n    <priority>0.6</priority>`
      )
    ),
  ];

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join("\n")}
</urlset>`;

  res.set("Content-Type", "application/xml");
  res.send(xml);
});

// /llms.txt: the file from public/ plus one line per note, read from the database.
const LLMS_NOTES_LINE = /^- \[Notes\]\(.*$/m;
app.get("/llms.txt", (_req, res, next) => {
  let text;
  try {
    text = fs.readFileSync(join(__dirname, "dist", "llms.txt"), "utf-8");
  } catch {
    return next();
  }
  const oneLine = (s) => s.replace(/\s+/g, " ").trim();
  const notes = readNotesList().map(
    (n) => `\n- [${oneLine(n.title)}](https://edkrystosik.com/notes/${n.slug}): ${oneLine(n.summary)}`
  );
  res
    .set({ "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=3600" })
    .send(text.replace(LLMS_NOTES_LINE, (line) => line + notes.join("")));
});

// HTML sitemap. Rendered into #root so plain GET requests and crawlers see every
// link; React (src/pages/SitemapPage.jsx) replaces it on load with the same list.
app.get(["/sitemap", "/sitemap/"], (_req, res) => {
  if (!INDEX_HTML_TEMPLATE) {
    return res.sendFile(indexHtmlPath);
  }
  const li = (p) => `<li><a href="${escapeHtml(p.path)}">${escapeHtml(p.title)}</a></li>`;
  const notes = listNotesForSitemap();
  const body =
    `<h1>Sitemap</h1><p>Every page on edkrystosik.com. Also available as <a href="/sitemap.xml">sitemap.xml</a>.</p>` +
    `<h2>Pages</h2><ul>${STATIC_PAGES.map(li).join("")}</ul>` +
    (notes.length ? `<h2>Notes</h2><ul>${notes.map(li).join("")}</ul>` : "");
  let html = injectMeta(INDEX_HTML_TEMPLATE, {
    title: "Sitemap | Ed Krystosik",
    description: "Every page on edkrystosik.com in one list: home, notes, and legal pages.",
    canonical: "https://edkrystosik.com/sitemap",
    ogTitle: "Sitemap | Ed Krystosik",
    ogDescription: "Every page on edkrystosik.com in one list: home, notes, and legal pages.",
    ogUrl: "https://edkrystosik.com/sitemap",
    ogType: "website",
  });
  html = html.replace(
    '<div id="root"></div>',
    () =>
      `<div id="root"><section class="pt-32 pb-24 px-6 min-h-screen"><div class="max-w-3xl mx-auto"><div class="${LEGAL_PROSE_CLASSES}">${body}</div></div></section></div>`
  );
  res.send(html);
});

// --- SEO meta injection routes (before static files + SPA catch-all) ---

// Homepage: /
app.get("/", pageReady(homePage), (req, res) => {
  // Markdown content negotiation: agents sending `Accept: text/markdown` get the
  // Markdown sibling; browsers (Accept: text/html) fall through to the SPA.
  const accept = req.headers.accept || "";
  if (accept.includes("text/markdown")) {
    res.set({
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Location": "/index.md",
      Vary: "Accept",
      "Cache-Control": "no-store",
    });
    return res.sendFile(join(__dirname, "dist", "index.md"), (err) => {
      if (err) res.status(404).send("# Not found\n");
    });
  }

  if (!INDEX_HTML_TEMPLATE) {
    return res.sendFile(indexHtmlPath);
  }

  const html = injectMeta(INDEX_HTML_TEMPLATE, {
    title: "Ed Krystosik — CAIO, Founder, Builder",
    description:
      "Ed Krystosik — CAIO at RAC/AI, co-founder of Audity, the operating system for boutique AI consulting firms.",
    canonical: "https://edkrystosik.com/",
    ogTitle: "Ed Krystosik",
    ogDescription:
      "CAIO at RAC/AI, co-founder of Audity, the operating system for boutique AI consulting firms.",
    ogUrl: "https://edkrystosik.com/",
    ogType: "website",
    jsonLd: {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "WebSite",
          "@id": "https://edkrystosik.com/#website",
          name: "Ed Krystosik",
          url: "https://edkrystosik.com/",
          description:
            "CAIO at RAC/AI, co-founder of Audity. Helping consultants add AI transformation audits to their practice.",
          publisher: { "@id": "https://edkrystosik.com/#person" },
        },
        {
          "@type": "Person",
          "@id": "https://edkrystosik.com/#person",
          name: "Ed Krystosik",
          url: "https://edkrystosik.com/",
          jobTitle: "Chief AI Officer (CAIO)",
          description:
            "CAIO at RAC/AI, co-founder of Audity. Helping consultants add AI transformation audits to their practice.",
          worksFor: [
            {
              "@type": "Organization",
              "@id": "https://www.racprojects.ai/#organization",
              name: "RAC Projects AI",
              alternateName: "RAC/AI",
              url: "https://www.racprojects.ai/",
            },
            {
              "@type": "Organization",
              "@id": "https://auditynow.com/#organization",
              name: "Audity",
              url: "https://auditynow.com/",
            },
          ],
          sameAs: [
            "https://x.com/edkrystosik",
            "https://www.youtube.com/@edkrystosik",
            "https://www.instagram.com/ed_krysto/",
            "https://www.linkedin.com/in/ed-krystosik/",
          ],
        },
      ],
    },
  });

  res.send(renderIntoRoot(html, "/", null));
});

// Blog post: /notes/:slug
app.get("/notes/:rawSlug", pageReady((req) => notePage(req.params.rawSlug)), (req, res) => {
  if (!INDEX_HTML_TEMPLATE) {
    return res.sendFile(indexHtmlPath);
  }

  const rawSlug = req.params.rawSlug;
  const slug = rawSlug.toLowerCase();

  // Mixed-case access: 301 to canonical lowercase URL.
  if (rawSlug !== slug) {
    return res.redirect(301, `/notes/${slug}`);
  }

  const note = readNote(slug);

  if (!note) {
    res.status(404).set("Cache-Control", "no-store").send(renderNotFound());
    return;
  }

  const url = `https://edkrystosik.com/notes/${note.slug}`;

  const html = injectMeta(INDEX_HTML_TEMPLATE, {
    title: `${note.title} | Ed Krystosik`,
    description: note.summary,
    canonical: url,
    ogTitle: note.title,
    ogDescription: note.summary,
    ogUrl: url,
    ogType: "article",
    jsonLd: {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "BlogPosting",
          headline: note.title,
          description: note.summary,
          datePublished: note.date,
          url: url,
          image: DEFAULT_OG_IMAGE,
          mainEntityOfPage: { "@type": "WebPage", "@id": url },
          author: {
            "@type": "Person",
            "@id": "https://edkrystosik.com/#person",
            name: "Ed Krystosik",
            url: "https://edkrystosik.com/",
            sameAs: [
              "https://x.com/edkrystosik",
              "https://www.youtube.com/@edkrystosik",
              "https://www.instagram.com/ed_krysto/",
              "https://www.linkedin.com/in/ed-krystosik/",
            ],
          },
          publisher: {
            "@type": "Person",
            "@id": "https://edkrystosik.com/#person",
            name: "Ed Krystosik",
            url: "https://edkrystosik.com/",
          },
        },
        {
          "@type": "BreadcrumbList",
          itemListElement: [
            { "@type": "ListItem", position: 1, name: "Home", item: "https://edkrystosik.com/" },
            { "@type": "ListItem", position: 2, name: "Notes", item: "https://edkrystosik.com/notes" },
            { "@type": "ListItem", position: 3, name: note.title, item: url },
          ],
        },
      ],
    },
  });

  res.send(renderIntoRoot(html, `/notes/${note.slug}`, { note }));
});

// Blog index: /notes
app.get("/notes", pageReady(notesPage), (_req, res) => {
  if (!INDEX_HTML_TEMPLATE) {
    return res.sendFile(indexHtmlPath);
  }

  const html = injectMeta(INDEX_HTML_TEMPLATE, {
    title: "Notes | Ed Krystosik",
    description:
      "Thoughts on building, AI strategy, and consulting. Working notes from Ed Krystosik.",
    canonical: "https://edkrystosik.com/notes",
    ogTitle: "Notes | Ed Krystosik",
    ogDescription:
      "Thoughts on building, AI strategy, and consulting. Working notes from Ed Krystosik.",
    ogUrl: "https://edkrystosik.com/notes",
    ogType: "website",
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: "Notes",
      description:
        "Thoughts on building, AI strategy, and consulting. Working notes from Ed Krystosik.",
      url: "https://edkrystosik.com/notes",
      author: {
        "@type": "Person",
        name: "Ed Krystosik",
        url: "https://edkrystosik.com/",
      },
    },
  });

  res.send(renderIntoRoot(html, "/notes", { notes: readNotesList() }));
});

// --- Legal pages: /privacy and /terms ---
// The text lives in content/*.md (also bundled into the client). It is rendered into
// #root here so plain GET requests and crawlers see the full text; React replaces it on load.

const LEGAL_PAGES = {
  "/privacy": {
    file: "privacy.md",
    title: "Privacy Policy | Ed Krystosik",
    description: "Privacy Policy for edkrystosik.com, the personal website of Ed Krystosik.",
  },
  "/terms": {
    file: "terms.md",
    title: "Terms of Use | Ed Krystosik",
    description: "Terms of Use for edkrystosik.com, the personal website of Ed Krystosik.",
  },
};

const LEGAL_PROSE_CLASSES =
  "prose prose-lg max-w-none " +
  "[&_h1]:text-3xl [&_h1]:md:text-4xl [&_h1]:font-bold [&_h1]:text-base-900 [&_h1]:mb-3 " +
  "[&_p]:text-base-600 [&_p]:leading-relaxed [&_p]:mb-5 " +
  "[&_a]:text-brand-500 [&_a]:underline [&_a:hover]:text-brand-600 " +
  "[&_h2]:text-xl [&_h2]:font-bold [&_h2]:text-base-900 [&_h2]:mt-10 [&_h2]:mb-3";

for (const [path, page] of Object.entries(LEGAL_PAGES)) {
  const markdown = fs.readFileSync(join(__dirname, "content", page.file), "utf-8");
  const body = marked.parse(markdown);
  const url = `https://edkrystosik.com${path}`;

  app.get(path, (_req, res) => {
    if (!INDEX_HTML_TEMPLATE) {
      return res.sendFile(indexHtmlPath);
    }

    let html = injectMeta(INDEX_HTML_TEMPLATE, {
      title: page.title,
      description: page.description,
      canonical: url,
      ogTitle: page.title,
      ogDescription: page.description,
      ogUrl: url,
      ogType: "website",
    });

    html = html.replace(
      '<div id="root"></div>',
      () =>
        `<div id="root"><section class="pt-32 pb-24 px-6 min-h-screen"><div class="max-w-3xl mx-auto"><div class="${LEGAL_PROSE_CLASSES}">${body}</div></div></section></div>`
    );

    res.send(html);
  });
}

// Common legal URLs 301 to the canonical pages.
app.get(["/privacy-policy", "/privacy-policy/"], (_req, res) => res.redirect(301, "/privacy"));
app.get(["/terms-of-service", "/terms-of-service/", "/terms-and-conditions", "/terms-and-conditions/"], (_req, res) =>
  res.redirect(301, "/terms")
);

// --- Static files (production) ---
// Hashed Vite assets get a long immutable cache. Everything else is short.

app.use(
  "/assets",
  express.static(join(__dirname, "dist", "assets"), {
    immutable: true,
    maxAge: "1y",
  })
);

app.use(
  express.static(join(__dirname, "dist"), {
    maxAge: "1h",
    // Serve the agent-readiness discovery files under /.well-known (a dot-dir).
    dotfiles: "allow",
    setHeaders(res, path) {
      if (path.endsWith(".html")) {
        res.setHeader("Cache-Control", "no-cache");
      }
      // Agent-readiness: send/express.static doesn't know these types.
      if (path.endsWith(".md") || path.endsWith("/llms.txt")) {
        res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      } else if (path.endsWith("/api-catalog")) {
        res.setHeader("Content-Type", "application/linkset+json; charset=utf-8");
      }
    },
  })
);

// SPA catch-all: only serve the SPA for routes that look like real client routes.
// Anything else is a true 404 (no soft-404 with HTTP 200).
app.get("/{*splat}", (_req, res) => {
  res.status(404).set("Cache-Control", "no-store").send(renderNotFound());
});

// --- Errors ---
// One plain JSON answer for every error (broken JSON, body too large, a bug in
// a route). No stack trace and no file path reaches the visitor; the details
// of a server error go to the log only.

const ERROR_TEXT = {
  400: "Bad request",
  404: "Not found",
  413: "Request body too large",
  415: "Unsupported media type",
};

app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const raw = err && (err.status || err.statusCode);
  const status = Number.isInteger(raw) && raw >= 400 && raw < 600 ? raw : 500;
  if (status >= 500) console.error(err);
  res
    .status(status)
    .set("Cache-Control", "no-store")
    .json({ error: ERROR_TEXT[status] || (status >= 500 ? "Server error" : "Request error") });
});

// --- Start ---

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on 0.0.0.0:${PORT}`);
});
