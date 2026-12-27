import { StrictMode, useEffect } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import App from "./App";
import { SsrProvider } from "./ssr";
import "./index.css";

const root = document.getElementById("root");

// While a browser that runs scripts attaches React to the server-written page,
// #root is hidden (index.css), so the page fades in as it always did instead of
// showing, vanishing and fading in. This shows it once React has attached.
function RevealWhenReady({ children }) {
  useEffect(() => {
    root.removeAttribute("data-ssr");
  }, []);
  return children;
}
const ssrScript = document.getElementById("ssr-data");

if (ssrScript) {
  // The server already wrote this page into #root: attach to it.
  const data = JSON.parse(ssrScript.textContent || "null");
  hydrateRoot(
    root,
    <StrictMode>
      <SsrProvider value={{ data, purify: null }}>
        <RevealWhenReady>
          <App />
        </RevealWhenReady>
      </SsrProvider>
    </StrictMode>
  );
} else {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}
