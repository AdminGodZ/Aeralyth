import { afterEach, describe, expect, it, vi } from "vitest";

import { triggerBlobDownload } from "@/lib/browser-download";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("triggerBlobDownload", () => {
  it.each(["image/svg+xml", "text/html", "application/zip", ""])(
    "saves a %j blob as plain bytes under its own name",
    async (type) => {
      vi.useFakeTimers();
      const anchor = { href: "", download: "", rel: "", click: vi.fn() };
      vi.stubGlobal("document", { createElement: () => anchor });
      const createObjectURL = vi
        .spyOn(URL, "createObjectURL")
        .mockReturnValue("blob:download");
      const revokeObjectURL = vi
        .spyOn(URL, "revokeObjectURL")
        .mockImplementation(() => undefined);
      const release = vi.fn();

      triggerBlobDownload(new Blob(["<svg/>"], { type }), "Logo.svg", release);

      const saved = createObjectURL.mock.calls[0][0] as Blob;
      expect(saved.type).toBe("application/octet-stream");
      expect(await saved.text()).toBe("<svg/>");
      expect(anchor.download).toBe("Logo.svg");
      expect(anchor.click).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:download");
      expect(release).toHaveBeenCalledOnce();
    },
  );
});
