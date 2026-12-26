// Checks content/go-links.json before a deploy: node scripts/check-go-links.mjs
import fs from "node:fs";

const file = new URL("../content/go-links.json", import.meta.url);
const text = fs.readFileSync(file, "utf-8");
const links = Object.entries(JSON.parse(text));
const problems = [];

for (const [name, target] of links) {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) problems.push(`${name}: use a-z, 0-9 and single dashes`);
  let url;
  try {
    url = new URL(target);
  } catch {
    problems.push(`${name}: the target is not a full address`);
    continue;
  }
  if (!target.startsWith("https://www.skool.com/my-agent-academy-4999/") || url.href !== target) {
    problems.push(`${name}: the target must be a page of the Skool group, written in its plain form`);
  }
  for (const tag of ["utm_source", "utm_campaign"]) {
    if (!url.searchParams.get(tag)) problems.push(`${name}: ${tag} is missing`);
  }
  // JSON.parse keeps only the last of two equal names, so count them in the text.
  if (text.split(`"${name}":`).length !== 2) problems.push(`${name}: the name is there twice`);
}
if (new Set(links.map(([, target]) => target)).size !== links.length) problems.push("two names have the same target");

if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`${links.length} links OK`);
