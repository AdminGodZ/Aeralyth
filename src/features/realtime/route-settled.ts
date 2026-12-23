import { createContext } from "react";

/**
 * False from the start of a realtime refresh until none has followed for a
 * moment. Every refresh empties the router's cache, so during an upload pages
 * fetched for later would be thrown away several times a second.
 */
export const RouteSettledContext = createContext(true);
