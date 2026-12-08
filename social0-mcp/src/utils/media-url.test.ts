/**
 * upload_media's `url` input is fetched from wherever the MCP server runs:
 * the user's own machine for the stdio server. An agent can be steered by
 * text it read (a comment, a DM) into passing a URL, so the fetch must not
 * reach the local network. The host check ran on the first URL only and the
 * fetch followed redirects, so any public URL answering 302 to a private
 * address got through, as did IPv6 private ranges and IPv4-mapped IPv6.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { readMediaFromUrl } from "./index.js";

const realFetch = globalThis.fetch;
let requested: string[] = [];
let routes: Record<string, () => Response> = {};

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

beforeEach(() => {
  requested = [];
  routes = {};
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requested.push(url);
    assert.equal(init?.redirect, "manual", "redirects must be checked hop by hop");
    const route = routes[url];
    if (!route) return new Response("not found", { status: 404 });
    return route();
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function redirectTo(location: string): () => Response {
  return () => new Response(null, { status: 302, headers: { Location: location } });
}

function png(): () => Response {
  return () =>
    new Response(PNG, { status: 200, headers: { "Content-Type": "image/png" } });
}

describe("readMediaFromUrl", () => {
  it("follows a redirect to another public host", async () => {
    routes["https://cdn.example.com/a.png"] = redirectTo("https://img.example.org/b.png");
    routes["https://img.example.org/b.png"] = png();

    const file = await readMediaFromUrl("https://cdn.example.com/a.png");

    assert.equal(file.mimeType, "image/png");
    assert.equal(file.size, PNG.byteLength);
  });

  for (const target of [
    "http://127.0.0.1:8080/admin.png",
    "http://169.254.169.254/latest/meta-data/x.png",
    "http://192.168.1.1/router.png",
    "/relative-but-fine.png",
  ]) {
    it(`checks the redirect target ${target}`, async () => {
      const resolved = new URL(target, "https://cdn.example.com/").toString();
      routes["https://cdn.example.com/a.png"] = redirectTo(target);
      routes[resolved] = png();

      if (target.startsWith("/")) {
        const file = await readMediaFromUrl("https://cdn.example.com/a.png");
        assert.equal(file.size, PNG.byteLength);
        return;
      }
      await assert.rejects(
        readMediaFromUrl("https://cdn.example.com/a.png"),
        /not allowed/,
      );
      assert.deepEqual(requested, ["https://cdn.example.com/a.png"]);
    });
  }

  it("gives up after too many redirects", async () => {
    for (let i = 0; i < 10; i++) {
      routes[`https://cdn.example.com/${i}.png`] = redirectTo(
        `https://cdn.example.com/${i + 1}.png`,
      );
    }
    await assert.rejects(readMediaFromUrl("https://cdn.example.com/0.png"), /redirect/i);
  });

  for (const host of [
    "http://[::ffff:127.0.0.1]/a.png",
    "http://[::ffff:7f00:1]/a.png",
    "http://[fd00::1]/a.png",
    "http://[fe80::1]/a.png",
    "http://[::]/a.png",
    "http://100.64.0.1/a.png",
    "http://2130706433/a.png",
    "http://224.0.0.1/a.png",
  ]) {
    it(`refuses ${host}`, async () => {
      await assert.rejects(readMediaFromUrl(host), /not allowed/);
      assert.deepEqual(requested, []);
    });
  }

  it("stops reading a body that runs past the size cap", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(1024 * 1024);
    routes["https://cdn.example.com/huge.png"] = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled++;
            if (pulled > 200) controller.close();
            else controller.enqueue(chunk);
          },
        }),
        { status: 200, headers: { "Content-Type": "image/png" } },
      );

    await assert.rejects(readMediaFromUrl("https://cdn.example.com/huge.png"), /too large/i);
    assert.ok(pulled < 60, `read ${pulled} MB before giving up`);
  });
});
