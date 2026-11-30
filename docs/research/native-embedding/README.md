# Embedded pages in the native apps

**Result.** Before this change, an embedded page did not draw in the iOS or macOS app. WebKit refused the frame because
the page's `frame-ancestors 'self'` did not match the frame's real ancestor, and so no `postMessage` could reach the
app either. The page now carries `frame-ancestors 'self' exact.invalid` (`NATIVE_FRAME_ANCESTOR` in `src/pages-route.ts`).
With that header, the frame draws and its post reaches the app on both platforms. A shared link keeps
`frame-ancestors 'none'`.

## The app's origin on iOS and macOS

The native apps have no app document. Exact's Apple hosts draw the app natively. Each `iframe` gets its own `WKWebView`
(`host/apple/webarm/WebArm.swift`, Exact pinned at `4d88fa4`, `sandbox/EXACT_COMMIT`). The frame's `src` is absolute:
the bake replaces `const origin` in `app/app.ts` with `EXACT_BACKEND_ORIGIN`, the agent's origin
(`js/bake/src/typescript.mjs`), so `EmbedFrame` frames `https://<agent>/api/p/<workspace>/<grant>/`.

What that web view loads depends on the frame (`WebArm.serve`, lines 811–877):

- A remote `src` with a `sandbox` attribute, which `EmbedFrame` in `app/app.contract` always has, is never loaded
  directly. On iOS `direct = local.map(fitsItsBox) ?? (remote == nil)` (line 854) is false for any remote source. On
  macOS `direct = local != nil || (web != nil && sandbox == nil) || …` (line 857) is false for a sandboxed one.
  WebKit cannot sandbox a top-level load (comment at line 807).
- Instead the web view loads a wrapper document at `https://exact.invalid/frame/<id>/index.html` through
  `loadSimulatedRequest` (lines 842–844 and 866). The wrapper uses `http://exact.invalid` when the page is `http:`.
  The wrapper holds `<iframe src="<page>" sandbox="…">` (`wrapper(error:)`, line 941).

So on both platforms the page's only ancestor has the origin **`https://exact.invalid`** in production, or
`http://exact.invalid` against a local `http:` Worker. That origin is not the agent's.

Messages go through the wrapper. The page's `parent` is the wrapper document, which forwards a `message` from the inner
frame to the app (`webkit.messageHandlers.exact`) only when `event.origin === guestOrigin` (line 968). `guestOrigin` is
`"null"` for a sandbox without `allow-same-origin` (line 994), which matches the page's opaque origin. Once the frame
loads, `parent.postMessage(text, "*")` is delivered.

## What WebKit does with `frame-ancestors`

Sources are from WebKit `main` at `8e12449cbcec79bd5430f136c05140a815e2daf9`.

- The check runs on the frame's navigation response. The network process calls
  `NetworkResourceLoader::shouldInterruptLoadForCSPFrameAncestorsOrXFrameOptions`
  (`Source/WebKit/NetworkProcess/NetworkResourceLoader.cpp:883–900`), and `DocumentLoader::responseReceived` calls the
  same check (`Source/WebCore/loader/DocumentLoader.cpp:1041`). Both build the policy with
  `ContentSecurityPolicy(URL { response.url() }, …)`.
- `'self'` is the response URL's origin: the constructor calls
  `updateSourceSelf(SecurityOrigin::create(m_protectedURL))`
  (`Source/WebCore/page/csp/ContentSecurityPolicy.cpp:101–107`, `285–289`). For our page that is the agent's origin,
  even though the page's `sandbox` gives the document an opaque origin.
- Each ancestor's origin is serialized to a URL and must match the source list
  (`ContentSecurityPolicyDirectiveList.cpp:106–134`, `checkFrameAncestors`). A top-level frame is always allowed
  (`ContentSecurityPolicy.cpp:571–583`, `598–611`).
- `'self'` matches through `urlMatchesSelf` (`ContentSecurityPolicySourceList.cpp:136`). A host source without a scheme
  takes the policy's own scheme (`ContentSecurityPolicySource.cpp:64–69`, `schemeMatches`).

CSP Level 3 says the same. §6.4.2.1 (_frame-ancestors Navigation Response Check_) walks each ancestor document's origin
against the source list with the response's self-origin. §6.7.2.8 matches `'self'` only to the same origin, or to the
same host upgraded to `https`. It matches a scheme-less host source only when the protected resource's scheme matches.

So `https://exact.invalid` fails `frame-ancestors 'self'` for `https://<agent>`, and WebKit stops the load. The frame
stays blank and the page's script never runs, so nothing is posted.

## Device runs

These runs used Exact's native test drives against the fixture backend (`pnpm app:exact test macos|ios …`). The macOS
app was built on this Mac, and the iOS app ran on the iOS 27.2 simulator. `POST /test/mode {"frameAncestors": …}` in
`app/server/fixture.ts` makes the fixture send a `frame-ancestors` directive; it sends none by default because the
fixture is not the web app's origin. `runs.txt` holds the output.

| Header the page is served with                 | macOS app                                                      | iOS simulator |
| ---------------------------------------------- | -------------------------------------------------------------- | ------------- |
| `frame-ancestors 'self'` (before)              | frame blank, no proposal (`proposalText is ""`)                | same          |
| `frame-ancestors 'self' exact.invalid` (after) | page draws, "The page asks to message Main · Mark step 2 done" | same          |

- Before, macOS: [macos-before.png](macos-before.png). The frame's box is empty and nothing is proposed.
- After, macOS: [macos-after.png](macos-after.png). "Launch checklist" draws and the page's post shows with Send.

The iOS run asserted the same states as the macOS run but has no picture. Its `screenshot` step wrote the same image
for both tests, scrolled past the frame, so neither image was kept.

The committed test `on a native app, a page served with the Worker's frame-ancestors draws and proposes its message`
(`app/embed.test.contract`, `on ios, macos`) passes on macOS. CI's web host skips it, because there the app's origin
is not the fixture's.

`pnpm app:exact test macos embed.test.contract` also shows that four web-written embed tests fail on the macOS host.
Three fail on taps that land on hidden or inert views in the Library menu, and one fails on sign-in timing. None of them
concerns framing, and they run on the web in CI.

## The fix

`src/pages.ts`: a page opened from the person's own grant is served with `frame-ancestors 'self' exact.invalid`, and a
shared link keeps `'none'`. The source has no scheme, so it matches only the page's own scheme, as Exact's wrapper uses
(an `https` page is not framed from `http://exact.invalid`). `.invalid` never resolves (RFC 6761, §6.4), so no web page
has this origin. A native app can give a web view any origin through `loadSimulatedRequest`, the agent's own included,
so `frame-ancestors` never kept native apps out. The grant is what limits who opens a page.

`test/page-headers.test.ts` checks the header's outcome, meaning which ancestors may frame a page, with a CSP 3 matcher:

- the web app and the native wrapper may frame a granted page, and other origins may not;
- nobody may frame a shared link.

Against the old header, the first test fails (`expected false to be true` for the native wrapper).

## Not proven

On a physical iPhone and an installed Mac build against the deployed Worker, embedded pages are expected to draw
because the simulator and macOS run the same WebKit check. A person can confirm it this way:

1. Install the iOS app built with `AGENT_URL=<production origin> pnpm app:exact ios`.
2. Sign in with a device token.
3. Ask Main to publish a page with `embed`, with a button that calls `parent.postMessage("Done", "*")`.
4. Check that the page draws in the message.
5. Press the button and check that "The page asks to message Main" shows under the page.
