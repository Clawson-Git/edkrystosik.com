import { marked } from "marked";

// Notes are written through the keyed API, but the HTML is still cleaned
// before it goes into the page: plain HTML only, no script, no event
// handler, no SVG or MathML, no form, no inline style. A leaked key must
// not become a script or a fake sign-in form on the site.
// The browser and the server both call this, so both get the same HTML.
export function noteContentToHtml(markdown, purify) {
  return purify.sanitize(marked.parse(markdown), {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "option"],
    FORBID_ATTR: ["style"],
  });
}
