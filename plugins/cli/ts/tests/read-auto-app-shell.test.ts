import { describe, expect, test } from "bun:test";
import { looksLikeAppShell } from "../src/browse/read/fetch.ts";
import { AUTO_NEEDS_BROWSER, readAuto } from "../src/browse/read/pages.ts";

const html = (head: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="UTF-8" />${head}</head><body>${body}</body></html>`;

const VITE_PRERENDERED = html(
  `<title>Skill · A design skill for coding agents</title><meta name="description" content="Rules and reference screens for agents." /><script type="module" crossorigin src="/assets/index-C3Gzr4kO.js"></script><link rel="modulepreload" crossorigin href="/assets/react-dom-D4A0s83-.js"><link rel="stylesheet" crossorigin href="/assets/index-k01d_jPF.css">`,
  `<div id="root"><main class="seo-shell"><h1>Design Skill</h1><p>A design skill for AI coding agents: rules for layout, spacing, type and colour, reference screens to copy from, and a checker, so the screens your agent builds come out clean.</p><nav><a href="/">Blocks</a> <a href="/docs">Docs</a> <a href="/pricing">Pricing</a></nav></main></div>`,
);
const VITE_EMPTY = html(`<title>App</title><script type="module" crossorigin src="/assets/index-abc.js"></script>`, `<div id="app"></div>`);
const CRA_EMPTY = html(`<title>React App</title><script defer="defer" src="/static/js/main.1a2b3c.js"></script>`, `<noscript>You need to enable JavaScript to run this app.</noscript><div id="root"></div>`);
const NEXT_SHORT = html(
  `<title>Dashboard</title>`,
  `<div id="__next"><div class="loading"><h1>Dashboard</h1><p>Your projects, deploys and usage at a glance, updated live as your team ships changes to production every day.</p></div></div><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{}},"page":"/dashboard"}</script><script src="/_next/static/chunks/main-1234.js" defer></script>`,
);
const NUXT_SHORT = html(
  `<title>Store</title>`,
  `<div id="__nuxt"><header><h1>Store</h1></header><p>Browse the catalogue of handmade goods from independent makers, shipped from small workshops around the world.</p></div><script>window.__NUXT__={state:{}}</script><script src="/_nuxt/entry.js" defer></script>`,
);

const STATIC_SHORT = html(
  `<title>Contact</title><script async src="https://analytics.example/script.js"></script>`,
  `<main><h1>Contact us</h1><p>Write to hello at example dot com, or call the front desk on weekdays between nine and five; we answer every message within a day.</p></main>`,
);
const STATIC_WRAPPER_NO_BUNDLE = html(
  `<title>About</title><script src="/js/menu.js"></script>`,
  `<div id="app"><h1>About</h1><p>We are a small studio that builds tools for writers, editors and translators, working from a shared office by the harbour since 2009.</p></div>`,
);
const SSR_LONG = html(
  `<title>Guide</title><script type="module" src="/assets/hydrate.js"></script>`,
  `<div id="root"><main><h1>Guide</h1><p>${"A server-rendered guide with its whole article in the HTML, so plain HTTP already has every word of it. ".repeat(10)}</p></main></div>`,
);

describe("looksLikeAppShell", () => {
  test.each([
    ["a Vite app whose mount node holds a prerendered SEO placeholder", VITE_PRERENDERED],
    ["a Vite app with an empty mount node", VITE_EMPTY],
    ["a Create React App shell with a noscript notice", CRA_EMPTY],
    ["a Next.js page with __NEXT_DATA__", NEXT_SHORT],
    ["a Nuxt page with window.__NUXT__", NUXT_SHORT],
  ])("flags %s", (_label, page) => {
    expect(looksLikeAppShell(page)).toBe(true);
  });

  test.each([
    ["a short static page with only an analytics script", STATIC_SHORT],
    ["a static page that wraps its content in #app without a module bundle", STATIC_WRAPPER_NO_BUNDLE],
  ])("leaves %s alone", (_label, page) => {
    expect(looksLikeAppShell(page)).toBe(false);
  });
});

describe("read --auto over real app-shell shapes", () => {
  test("app shells need the browser while short static pages and fully server-rendered apps stay on HTTP", async () => {
    const pages: Record<string, string> = {
      "/vite-prerendered": VITE_PRERENDERED,
      "/vite-empty": VITE_EMPTY,
      "/cra": CRA_EMPTY,
      "/next": NEXT_SHORT,
      "/nuxt": NUXT_SHORT,
      "/static-short": STATIC_SHORT,
      "/static-wrapper": STATIC_WRAPPER_NO_BUNDLE,
      "/ssr-long": SSR_LONG,
    };
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const page = pages[new URL(req.url).pathname];
        return page ? new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("nope", { status: 404 });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const shells = ["/vite-prerendered", "/vite-empty", "/cra", "/next", "/nuxt"];
      const kept = ["/static-short", "/static-wrapper", "/ssr-long"];
      const out = await readAuto([...shells, ...kept].map((path) => `${base}${path}`), 5, {});
      const byPath = new Map(out.map((record) => [new URL(String(record["url"])).pathname, record]));
      for (const path of shells) {
        const record = byPath.get(path);
        expect({ path, code: record?.["code"] }).toEqual({ path, code: AUTO_NEEDS_BROWSER });
        expect(String(record?.["error"])).toContain("read it without --auto");
      }
      for (const path of kept) {
        const record = byPath.get(path);
        expect({ path, source: record?.["source"], error: record?.["error"] }).toEqual({ path, source: "http", error: undefined });
        expect(String(record?.["text"]).length).toBeGreaterThan(120);
      }
    } finally {
      server.stop(true);
    }
  });
});
