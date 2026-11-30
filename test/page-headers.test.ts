import { describe, expect, it } from "vitest";
import { pageHeaders } from "../src/pages-route.ts";

/**
 * Whether a document at `ancestor` may frame the page served at `page` with `policy`, as a browser decides it from the
 * policy's `frame-ancestors` (CSP 3, §6.4.2.1 and §6.7.2.8): `'none'`, `'self'` and host sources, with or without a
 * scheme, on default ports. A policy without the directive lets anyone frame the page.
 */
const mayFrame = (policy: string, page: string, ancestor: string): boolean => {
  const sources = policy
    .split(";")
    .map((directive) => directive.trim().split(/\s+/u))
    .find(([name]) => name === "frame-ancestors")
    ?.slice(1);
  if (sources === undefined) return true;
  const self = new URL(page);
  const by = new URL(ancestor);
  // `http:` in a source also matches `https:`; nothing else crosses schemes.
  const schemeMatches = (scheme: string) =>
    scheme === by.protocol || (scheme === "http:" && by.protocol === "https:");
  return sources.some((source) => {
    if (source === "'none'") return false;
    if (source === "'self'")
      return by.origin === self.origin || (by.host === self.host && by.protocol === "https:");
    const host = /^(?:([a-z][a-z\d+.-]*):\/\/)?([^:/]+)$/u.exec(source);
    if (host === null) return false;
    return (
      schemeMatches(host[1] === undefined ? self.protocol : `${host[1]}:`) && host[2] === by.host
    );
  });
};

const html = { path: "index.html", type: "text/html; charset=utf-8", bytes: new Uint8Array() };
const policy = (shared: boolean) =>
  pageHeaders(html, "page", "Launch checklist", shared).get("Content-Security-Policy")!;

// The ancestor each host frames a page from: the web app is the Worker's own origin; Exact's iOS and macOS hosts draw a
// sandboxed remote frame inside a wrapper at exact.invalid, in the page's scheme (Exact's host/apple/webarm/WebArm.swift).
const AGENT = "https://agent.example";
const PAGE = `${AGENT}/api/p/repo/p50.1700043200000.c2ln/`;
const NATIVE = "https://exact.invalid";
const LOCAL = "http://127.0.0.1:8787";
const LOCAL_PAGE = `${LOCAL}/api/p/repo/p50.1700043200000.c2ln/`;

describe("who may frame a page", () => {
  it("frames a page the person opens in the web app and in the native apps, and nowhere else", () => {
    expect(mayFrame(policy(false), PAGE, AGENT)).toBe(true);
    expect(mayFrame(policy(false), PAGE, NATIVE)).toBe(true);
    // A local Worker serves over http, and Exact's wrapper then takes http too.
    expect(mayFrame(policy(false), LOCAL_PAGE, LOCAL)).toBe(true);
    expect(mayFrame(policy(false), LOCAL_PAGE, "http://exact.invalid")).toBe(true);
    const strangers = ["https://evil.example", "http://exact.invalid"];
    expect(strangers.filter((stranger) => mayFrame(policy(false), PAGE, stranger))).toEqual([]);
  });

  it("frames a page opened from its shared link nowhere, the app included", () => {
    const ancestors = [AGENT, NATIVE, "https://evil.example"];
    expect(ancestors.filter((ancestor) => mayFrame(policy(true), PAGE, ancestor))).toEqual([]);
  });
});
