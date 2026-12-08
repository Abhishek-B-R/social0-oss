import { describe, expect, it, vi } from "vitest";
import { onRequest } from "./_middleware";

const html = () =>
  new Response("<html><head><title>x</title></head><body><div id=\"root\"></div></body></html>", {
    headers: { "content-type": "text/html" },
  });

const call = (url: string, accept = "text/html") =>
  onRequest({ request: new Request(url, { headers: { accept } }), next: vi.fn(async () => html()) });

describe("pages middleware", () => {
  it("trailing-slash redirect stays on social0.app for a double-slash path", async () => {
    const res = await call("https://social0.app//evil.com/?a=1");
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://social0.app/evil.com?a=1");
  });

  it("still strips a normal trailing slash", async () => {
    const res = await call("https://social0.app/pricing/");
    expect(res.headers.get("location")).toBe("https://social0.app/pricing");
  });

  it("forbids framing on every response", async () => {
    for (const url of ["https://social0.app/", "https://social0.app/pricing/"]) {
      const res = await call(url);
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    }
  });

  it("serves one JSON-LD block on the landing page", async () => {
    const body = await (await call("https://social0.app/")).text();
    expect(body.match(/application\/ld\+json/g)).toHaveLength(1);
  });
});
