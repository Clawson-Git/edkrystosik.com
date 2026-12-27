import { createContext, useContext } from "react";

// Data the server already holds when it renders a page (the notes list, one
// note). The browser reads the same data from the page itself, so the first
// paint matches the HTML the server sent and no second fetch is needed.
// `purify` is only set on the server: DOMPurify needs a DOM there.
const SsrContext = createContext({ data: null, purify: null });

export const SsrProvider = SsrContext.Provider;

export function useSsr() {
  return useContext(SsrContext);
}
