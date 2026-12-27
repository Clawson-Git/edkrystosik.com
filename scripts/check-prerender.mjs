// Checks that every page carries its text in the HTML the server returns
// (what a reader that runs no script sees), that every sitemap address answers
// 200, and that the /go/ links still redirect:
//   node scripts/check-prerender.mjs http://localhost:3001
//   node scripts/check-prerender.mjs https://edkrystosik.com
import fs from "node:fs";

const base = (process.argv[2] || "http://localhost:3001").replace(/\/$/, "");
const MIN_WORDS = 150; // the empty page held about 11 words; the shortest real page holds more than this
const problems = [];

// The text a reader without scripts sees: the body, minus script, style and noscript blocks and tags.
function visibleText(html) {
  const body = (html.match(/<body[^>]*>([\s\S]*)<\/body>/i) || [, html])[1];
  return body
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const sitemap = await (await fetch(`${base}/sitemap.xml`)).text();
const paths = [...sitemap.matchAll(/<loc>https:\/\/edkrystosik\.com([^<]*)<\/loc>/g)].map((m) => m[1] || "/");
if (paths.length < 5) problems.push(`sitemap.xml lists only ${paths.length} addresses`);

for (const path of paths) {
  const res = await fetch(base + path, { redirect: "manual" });
  const html = await res.text();
  const words = visibleText(html).split(" ").filter(Boolean).length;
  const h1 = (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [, ""])[1].replace(/<[^>]+>/g, "").trim();
  console.log(`${res.status} ${String(words).padStart(5)} words  h1=${JSON.stringify(h1.slice(0, 50))}  ${path}`);
  if (res.status !== 200) problems.push(`${path}: status ${res.status}, expected 200`);
  if (words < MIN_WORDS) problems.push(`${path}: only ${words} words in the HTML, expected at least ${MIN_WORDS}`);
  if (!h1) problems.push(`${path}: no <h1> in the HTML`);
}

const links = Object.entries(JSON.parse(fs.readFileSync(new URL("../content/go-links.json", import.meta.url), "utf-8")));
for (const [name, target] of links) {
  const res = await fetch(`${base}/go/${name}`, { redirect: "manual" });
  const where = res.headers.get("location");
  if (res.status < 300 || res.status > 399 || where !== target) {
    problems.push(`/go/${name}: status ${res.status}, location ${where}; expected a redirect to ${target}`);
  }
}
console.log(`${links.length} /go/ links checked`);

if (problems.length) {
  console.error("\n" + problems.join("\n"));
  process.exit(1);
}
console.log(`\n${paths.length} pages OK`);
