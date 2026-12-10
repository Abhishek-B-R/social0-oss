import { describe, expect, it, vi } from "vitest";

vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/db/schema", () => import("../db/schema.js"));
vi.mock("@/lib/workspace/session", () => ({ requireWorkspaceSession: vi.fn() }));

const { cleanSnippetInput, SNIPPET_LIMITS } = await import("../services/snippets.js");

describe("cleanSnippetInput", () => {
  it("trims the name and keeps the body's inner whitespace", () => {
    expect(cleanSnippetInput({ name: "  Launch tags ", body: "#a #b\n\nLink in bio " })).toEqual({
      ok: true,
      value: { name: "Launch tags", body: "#a #b\n\nLink in bio" },
    });
  });

  it("names an untitled snippet after its first line", () => {
    const res = cleanSnippetInput({ name: "", body: "\n#growth #marketing\nsecond line" });
    expect(res).toEqual({ ok: true, value: { name: "#growth #marketing", body: "#growth #marketing\nsecond line" } });
  });

  it("caps the derived name length", () => {
    const res = cleanSnippetInput({ body: "x".repeat(200) });
    expect(res.ok && res.value.name.length).toBe(SNIPPET_LIMITS.name);
  });

  it("rejects an empty body, an overlong body or name, and non-strings", () => {
    expect(cleanSnippetInput({ name: "x", body: "   " }).ok).toBe(false);
    expect(cleanSnippetInput({ name: "x", body: "a".repeat(SNIPPET_LIMITS.body + 1) }).ok).toBe(false);
    expect(cleanSnippetInput({ name: "n".repeat(SNIPPET_LIMITS.name + 1), body: "a" }).ok).toBe(false);
    expect(cleanSnippetInput({ name: 5, body: ["a"] } as never).ok).toBe(false);
    expect(cleanSnippetInput(null as never).ok).toBe(false);
  });
});
