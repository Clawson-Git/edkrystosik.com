import { renderToString } from "react-dom/server";
import { StaticRouter } from "react-router-dom";
import { AppRoutes } from "./App";
import { SsrProvider } from "./ssr";

// Called by server.js for the pages that are not plain Markdown text:
// "/", "/notes" and "/notes/:slug". Returns the HTML that goes inside #root.
export function render(url, data, purify) {
  const html = renderToString(
    <SsrProvider value={{ data, purify }}>
      <StaticRouter location={url}>
        <AppRoutes />
      </StaticRouter>
    </SsrProvider>
  );
  // framer-motion writes its start state ("opacity:0", slid down a little) into
  // style attributes. The browser policy (CSP) blocks inline style attributes
  // and logs an error for each one, so leave them out; the browser sets the
  // same start state from script when it attaches to the page (main.jsx).
  return html.replace(/ style="opacity:0(?:;transform:[^"<>]*)?"/g, "");
}
