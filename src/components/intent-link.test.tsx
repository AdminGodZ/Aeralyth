import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { RouteSettledContext } from "@/features/realtime/route-settled";
import { IntentLink } from "./intent-link";

// Static markup leaves out what a link prefetches, so expose it.
vi.mock("next/link", () => ({
  default: ({ prefetch }: { prefetch: boolean | null; children: ReactNode }) =>
    String(prefetch),
  useLinkStatus: () => ({ pending: false }),
}));

const prefetches = (settled: boolean, idlePrefetch?: boolean | null) =>
  renderToStaticMarkup(
    <RouteSettledContext value={settled}>
      <IntentLink href="/files" idlePrefetch={idlePrefetch} />
    </RouteSettledContext>,
  );

it("fetches what the link asks for while nothing changes", () => {
  expect(prefetches(true)).toBe("false");
  expect(prefetches(true, null)).toBe("null");
  expect(prefetches(true, true)).toBe("true");
});

it("fetches nothing ahead while one refresh follows another", () => {
  expect(prefetches(false)).toBe("false");
  expect(prefetches(false, null)).toBe("false");
  expect(prefetches(false, true)).toBe("false");
});
