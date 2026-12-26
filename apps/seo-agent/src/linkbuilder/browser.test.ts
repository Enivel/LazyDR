import test, { after } from "node:test";
import assert from "node:assert/strict";
import { chromium, type BrowserContext } from "playwright-core";
import { BrowserSession, chromeExecutable } from "./browser.js";
import { SUPPRESS_PERMISSION_PROMPTS_JS, reconcileSessionTabs } from "./ego-session-guards.mjs";
import { googleSignIn } from "./google-auth.js";

const EMAIL = "tester9bba@example.org";
const browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true });
after(() => browser.close());

const SITE = `<!doctype html><html><body>
  <h1>Great article</h1><p>Body text</p>
  <div id="status">anonymous</div>
  <button id="g" onclick="window.open('https://accounts.google.com/o/oauth2/v2/auth?scope=' + (window.SCOPE || 'email'), 'g', 'width=500,height=600')">Sign in with Google</button>
  <form onsubmit="event.preventDefault();document.getElementById('done').textContent='Thanks, comment awaiting moderation'">
    <label for="c">Comment</label><textarea id="c" required></textarea>
    <input name="url" placeholder="Website">
    <div contenteditable="true" aria-label="Rich editor"></div>
    <button type="submit">Post Comment</button>
  </form>
  <div id="done"></div>
  <iframe src="https://widget.test/frame"></iframe>
  <script>window.addEventListener('message', (e) => { if (e.data === 'signed-in') document.getElementById('status').textContent = 'Commenting as Tester'; });</script>
</body></html>`;

function googlePage(url: URL) {
  if (url.pathname.startsWith("/o/oauth2")) {
    return `<html><body><h1>Choose an account</h1><div data-identifier="${EMAIL}" onclick="location.href='/consent?scope=${url.searchParams.get("scope")}'">Tester ${EMAIL}</div><div>Use another account</div></body></html>`;
  }
  const sensitive = url.searchParams.get("scope") === "gmail";
  return `<html><body><p>Site wants to access your Google Account</p><p>${sensitive ? "Read, compose and send emails from your Gmail account" : "name, email address and profile picture"}</p>
    <button onclick="window.opener.postMessage('signed-in','*');window.close()">Continue</button><button onclick="window.close()">Cancel</button></body></html>`;
}

async function context(): Promise<BrowserContext> {
  const ctx = await browser.newContext();
  await ctx.route("https://site.test/**", (route) => route.fulfill({ contentType: "text/html", body: SITE }));
  await ctx.route("https://widget.test/**", (route) => route.fulfill({ contentType: "text/html", body: "<button>Frame button</button>" }));
  await ctx.route("https://accounts.google.com/**", (route) => route.fulfill({ contentType: "text/html", body: googlePage(new URL(route.request().url())) }));
  return ctx;
}

test("snapshot exposes elements across frames and actions use their refs", async () => {
  const ctx = await context();
  const session = new BrowserSession(ctx, await ctx.newPage(), ["site.test"]);
  await session.goto("https://site.test/post");
  const snap = await session.snapshot();
  const find = (name: string) => snap.elements.find((el) => el.name.includes(name))!;
  assert.equal(find("Comment").tag, "textarea");
  assert.equal(find("Rich editor").type, "richtext");
  assert.match(find("Frame button").ref, /^f\de\d+$/);
  await session.type(find("Comment").ref, "Nice write-up about testing.");
  await session.type(find("Rich editor").ref, "Rich text works");
  await session.type(find("Website").ref, "https://zeta.example");
  await session.click(find("Frame button").ref);
  await session.click(find("Post Comment").ref);
  assert.match(await session.page.locator("#done").innerText(), /awaiting moderation/);
  assert.equal(session.isAllowedUrl("https://sub.site.test/x"), true);
  assert.equal(session.isAllowedUrl("https://evil.test/"), false);
  await ctx.close();
});

test("google popup sign-in picks the account and confirms basic consent", async () => {
  const ctx = await context();
  const session = new BrowserSession(ctx, await ctx.newPage(), ["site.test"]);
  await session.goto("https://site.test/post");
  const button = (await session.snapshot()).elements.find((el) => el.name === "Sign in with Google")!;
  const result = await googleSignIn(session, EMAIL, button.ref);
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.equal(await session.page.locator("#status").innerText(), "Commenting as Tester");
  assert.equal(new URL(session.page.url()).hostname, "site.test", "control returns to the site page");
  await ctx.close();
});

test("google consent asking for Gmail access is refused", async () => {
  const ctx = await context();
  const session = new BrowserSession(ctx, await ctx.newPage(), ["site.test"]);
  await session.goto("https://site.test/post");
  await session.page.evaluate(() => { (window as unknown as { SCOPE: string }).SCOPE = "gmail"; });
  const button = (await session.snapshot()).elements.find((el) => el.name === "Sign in with Google")!;
  const result = await googleSignIn(session, EMAIL, button.ref);
  assert.equal(result.status, "blocked");
  assert.equal(result.status === "blocked" && result.blockCode, "oauth_scope_rejected");
  await ctx.close();
});

test("links are written into iframe editors through the editor API and verified", async () => {
  const ctx = await browser.newContext();
  // A TinyMCE-like editor: the body lives in an iframe, synthetic paste is ignored, only the editor API sets content.
  const page = `<!doctype html><html><body><iframe id="ed" srcdoc="<body contenteditable='true'></body>"></iframe>
<script>
document.getElementById('ed').addEventListener('load', () => {
  const body = document.getElementById('ed').contentDocument.body;
  body.addEventListener('paste', (e) => e.preventDefault());
  window.tinymce = { activeEditor: { getBody: () => body, getDoc: () => body.ownerDocument, setContent: (html) => { body.innerHTML = html; } }, get: () => [window.tinymce.activeEditor] };
});
</script></body></html>`;
  await ctx.route("https://forum.test/**", (route) => route.fulfill({ contentType: "text/html", body: page }));
  const session = new BrowserSession(ctx, await ctx.newPage(), ["forum.test"]);
  await session.goto("https://forum.test/t/1");
  const editor = (await session.snapshot()).elements.find((el) => el.type === "richtext")!;
  const method = await session.insertLinkedHtml(editor.ref, '<p>Nice <a href="https://zeta.example">Zeta</a></p>', "Nice https://zeta.example", "https://zeta.example");
  assert.equal(method, "TinyMCE 接口");
  assert.deepEqual(await session.countTexts(["nice zeta"]), [1]);
  await ctx.close();
});

test("an isolated profile keeps a synthetic local marker between the manual and automated windows", async () => {
  const { spawn } = await import("node:child_process");
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { manualChromeArgs } = await import("./browser.js");
  const dir = mkdtempSync(join(tmpdir(), "lb-profile-"));
  const fixture = async (context: BrowserContext) => {
    await context.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<p>fixture</p>" }));
    const tab = await context.newPage();
    await tab.goto("https://profile.test/");
    return tab;
  };
  const manual = spawn(chromeExecutable(), manualChromeArgs(dir, "about:blank", ["--headless=new", "--remote-debugging-port=0"]), { stdio: "ignore" });
  try {
    let attached: import("playwright-core").Browser | null = null;
    for (let i = 0; i < 40 && !attached; i++) {
      try {
        const port = Number(readFileSync(join(dir, "DevToolsActivePort"), "utf8").split("\n")[0]);
        if (port > 0) attached = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      } catch { /* The fixture browser is still starting. */ }
      if (!attached) await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(attached, "manual Chrome did not start");
    const page = await fixture(attached.contexts()[0]);
    await page.evaluate(() => localStorage.setItem("profile-marker", "retained"));
    const exited = new Promise((resolve) => manual.on("exit", resolve));
    await (await attached!.contexts()[0].newCDPSession(page)).send("Browser.close").catch(() => undefined);
    await exited;
    await attached!.close().catch(() => undefined);
    // 3) the automated browser opens the same profile the way the app does
    const context = await chromium.launchPersistentContext(dir, { executablePath: chromeExecutable(), headless: true, args: manualChromeArgs(dir, "about:blank").slice(1, -1).filter((a) => !a.startsWith("--user-data-dir")), ignoreDefaultArgs: ["--enable-automation"] });
    try {
      const tab = await fixture(context);
      assert.equal(await tab.evaluate(() => localStorage.getItem("profile-marker")), "retained");
    } finally { await context.close(); }
  } finally {
    if (manual.exitCode === null) manual.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Google page that asks for an e-mail address is reported as 'not signed in' and nothing is pressed", async () => {
  const ctx = await browser.newContext();
  await ctx.route("https://site.test/**", (route) => route.fulfill({ contentType: "text/html", body: `<button onclick="window.open('https://accounts.google.com/v3/signin/identifier','g','width=500,height=600')">Sign in with Google</button>` }));
  // Signed-out Google: an e-mail prompt with a "Next" button that does nothing for an empty field.
  await ctx.route("https://accounts.google.com/**", (route) => route.fulfill({ contentType: "text/html", body: `<html><body><h1>Sign in</h1><p>Use your Google Account</p><label>Email or phone</label><input id="x" style="display:none"><button onclick="window.nextClicks=(window.nextClicks||0)+1">Next</button></body></html>` }));
  const session = new BrowserSession(ctx, await ctx.newPage(), ["site.test"]);
  await session.goto("https://site.test/");
  const button = (await session.snapshot()).elements.find((el) => el.name === "Sign in with Google")!;
  const result = await googleSignIn(session, EMAIL, button.ref);
  assert.equal(result.status, "needs_human");
  assert.equal(result.status === "needs_human" && result.signedOut, true);
  const popup = [...session.pages.values()].find((page) => page.url().includes("accounts.google.com"))!;
  assert.equal(await popup.evaluate(() => (window as unknown as { nextClicks?: number }).nextClicks ?? 0), 0, "the Next button was never pressed");
  await ctx.close();
});

test("Google session probes require a stable, visible account signal on the right origin", async () => {
  const { browserManager } = await import("./browser.js");
  const { probeGoogleSession } = await import("./ego-session-guards.mjs");
  const account = '<a href="/personal-info">Profile</a><a href="/security">Security</a>';
  const email = '<input id="identifierId" type="email"><button>Next</button>';
  for (const [url, html, expected] of [
    ["https://myaccount.google.com/", account, "ok"],
    ["https://myaccount.google.com/u/0/", '<a href="/u/0/personal-info">Profile</a><a href="/u/0/data-and-privacy">Privacy</a>', "ok"],
    ["https://myaccount.google.com/intro", account, "unknown"],
    ["https://myaccount.google.com/", '<a href="https://outside.example/personal-info">Info</a><a href="/security">Security</a>', "unknown"],
    ["https://myaccount.google.com/", account + '<a href="https://accounts.google.com/v3/signin/identifier">Sign in</a>', "unknown"],
    ["https://myaccount.google.com/", '<a href="https://accounts.google.com/LogoutHelp">Help</a>', "unknown"],
    ["https://myaccount.google.com/", '<div style="opacity:0">' + account + '</div>', "unknown"],
    ["https://myaccount.google.com/", '<a href="https://accounts.google.com/SignOutOptions">Account</a>', "ok"],
    ["https://myaccount.google.com/", "<h1>Public sign-in page</h1>", "unknown"],
    ["https://myaccount.google.com/", '<div hidden>' + account + '</div>', "unknown"],
    ["https://myaccount.google.com.example.test/", account, "unknown"],
    ["https://accounts.google.com/v3/signin/identifier", email, "signed_out"],
    ["https://accounts.google.com/v3/signin/identifier", email + '<input type="password">', "unknown"],
    ["https://accounts.google.com/signin/identifier/challenge", email, "unknown"],
    ["https://accounts.google.com/v3/signin/identifier", "<p>Loading</p>", "unknown"],
    ["https://accounts.google.com/v3/signin/challenge/pwd", email, "unknown"],
    ["https://accounts.google.com/AccountChooser", email, "unknown"],
  ] as const) {
    const ctx = await browser.newContext();
    try {
      await ctx.route("**/*", route => route.fulfill({ contentType: "text/html", body: html }));
      const page = await ctx.newPage();
      const state = await probeGoogleSession({
        goto: () => page.goto(url), waitForTimeout: async () => {}, evaluate: script => page.evaluate(script),
      });
      assert.equal(state, expected, url);
    } finally { await ctx.close(); }
  }
  const offline = await browser.newContext();
  await offline.route("**/*", route => route.abort());
  assert.equal(await browserManager.checkGoogleSession(offline), "unknown");
  assert.equal(offline.pages().length, 0);
  await offline.close();
  assert.equal(await probeGoogleSession({ goto: async () => ({ status: 302 }), waitForTimeout: async () => {}, evaluate: async () => "ok" }), "unknown");
  const changing = ["ok", "signed_out"];
  assert.equal(await probeGoogleSession({ goto: async () => null, waitForTimeout: async () => {}, evaluate: async () => changing.shift() }), "unknown");
  assert.equal(await probeGoogleSession({ goto: async () => ({ status: 503 }), waitForTimeout: async () => {}, evaluate: async () => "ok" }), "unknown");
});

test("snapshot detects captcha widgets & shadow DOM controls, and select works on custom dropdowns", async () => {
  const ctx = await browser.newContext();
  const html = `<!doctype html><html><body>
    <div id="host"></div>
    <div class="g-recaptcha" data-sitekey="abc"></div>
    <div id="dd" role="combobox" tabindex="0" onclick="document.getElementById('menu').style.display='block'">Choose Month</div>
    <ul id="menu" style="display:none"><li role="option" onclick="document.getElementById('dd').textContent='March';this.parentNode.style.display='none'">March</li></ul>
    <script>
      const root = document.getElementById('host').attachShadow({ mode: 'open' });
      root.innerHTML = '<button>Shadow Submit</button>';
    </script>
  </body></html>`;
  await ctx.route("https://custom.test/**", (route) => route.fulfill({ contentType: "text/html", body: html }));
  const session = new BrowserSession(ctx, await ctx.newPage(), ["custom.test"]);
  await session.goto("https://custom.test/");
  const snap = await session.snapshot();
  assert.ok(snap.captchas?.includes("reCAPTCHA"), "reCAPTCHA container is detected");
  assert.ok(snap.elements.some((el) => el.name === "Shadow Submit"), "open shadow DOM element is collected");
  const dd = snap.elements.find((el) => el.name === "Choose Month")!;
  await session.select(dd.ref, "March");
  assert.equal(await session.page.locator("#dd").innerText(), "March");
  await ctx.close();
});

test("COLLECT prioritizes form controls past 450 links and findLink ignores links inside contenteditable", async () => {
  const ctx = await browser.newContext();
  const links = Array.from({ length: 450 }, (_, i) => `<a href="/p/${i}">Link ${i}</a>`).join("");
  const html = `<!doctype html><html><body>${links}
    <div id="ed" contenteditable="true"><a href="https://zeta.example">Draft link</a></div>
    <form><label for="c">Bottom Comment</label><textarea id="c"></textarea><button type="submit">Post Now</button></form>
  </body></html>`;
  await ctx.route("https://longpage.test/**", (route) => route.fulfill({ contentType: "text/html", body: html }));
  const session = new BrowserSession(ctx, await ctx.newPage(), ["longpage.test"]);
  await session.goto("https://longpage.test/");
  const snap = await session.snapshot();
  assert.ok(snap.elements.some((el) => el.name === "Bottom Comment" && el.tag === "textarea"), "bottom textarea must not be dropped by 400-element cap");
  assert.ok(snap.elements.some((el) => el.name === "Post Now" && el.tag === "button"), "bottom submit button must not be dropped");
  assert.equal(await session.findLink("https://zeta.example"), null, "links inside contenteditable draft must not count as published");
  await session.page.evaluate(() => {
    const a = document.createElement("a");
    a.href = "https://zeta.example";
    a.textContent = "Published";
    document.body.append(a);
  });
  assert.equal((await session.findLink("https://zeta.example"))?.href, "https://zeta.example/");
  await ctx.close();
});

test("google challenge/pk stops without clicking Next and closes popup; single signed-in account falls back automatically", async () => {
  const ctx = await browser.newContext();
  await ctx.route("https://site.test/**", (route) => route.fulfill({ contentType: "text/html", body: `<button id="pk" onclick="window.open('https://accounts.google.com/v3/signin/challenge/pk?TL=1','g','width=500,height=600')">Sign in PK</button><button id="one" onclick="window.open('https://accounts.google.com/o/oauth2/v2/auth','g2','width=500,height=600')">Sign in One</button>` }));
  await ctx.route("https://accounts.google.com/**", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.includes("/challenge/pk")) {
      return route.fulfill({ contentType: "text/html", body: `<html><body><h1>Verify</h1><button onclick="window.clicks=(window.clicks||0)+1">Continue</button></body></html>` });
    }
    if (u.pathname.startsWith("/o/oauth2")) {
      return route.fulfill({ contentType: "text/html", body: `<html><body><h1>Choose an account</h1><div data-identifier="tester4d48@example.org" onclick="window.close()">Alt tester4d48@example.org</div></body></html>` });
    }
    return route.fulfill({ contentType: "text/html", body: "<html><body>ok</body></html>" });
  });
  const session = new BrowserSession(ctx, await ctx.newPage(), ["site.test"]);
  await session.goto("https://site.test/");
  const snap = await session.snapshot();
  const pkRes = await googleSignIn(session, EMAIL, snap.elements.find((e) => e.name === "Sign in PK")!.ref);
  assert.equal(pkRes.status, "needs_human");
  assert.equal(new URL(session.page.url()).hostname, "site.test", "popup closed and control returned to site page");

  const oneRes = await googleSignIn(session, EMAIL, snap.elements.find((e) => e.name === "Sign in One")!.ref);
  assert.equal(oneRes.status, "ok", "sole signed-in Google account is picked automatically");
  await ctx.close();
});

test("scroll(bottom) waits dynamically for slow Wix lazy comments (2.6s) and returns fast on plain pages", async () => {
  const ctx = await browser.newContext();
  // 模拟网速较慢的 Wix 博客：滚经正文下方触发 IntersectionObserver，先显示 Loading...，2.6 秒后才渲染 Write a comment 按钮
  const slowWix = `<!doctype html><html><head><meta name="generator" content="Wix.com Website Builder"></head><body>
    <main data-hook="post-page-root"><article style="height:1800px">Article body</article><section id="mount" style="min-height:40px">Loading comments...</section></main>
    <footer style="height:700px">Footer</footer>
    <script>
      const mount = document.getElementById('mount');
      new IntersectionObserver((entries, obs) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        obs.disconnect();
        setTimeout(() => { mount.innerHTML = '<div data-hook="comment-box"><button data-hook="comment-box-placeholder">Write a comment...</button></div>'; }, 2600);
      }).observe(mount);
    </script></body></html>`;
  await ctx.route("https://slow-wix.test/**", (route) => route.fulfill({ contentType: "text/html", body: slowWix }));
  await ctx.route("https://plain-fast.test/**", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><html><body><p>Simple page without comments</p></body></html>" }));

  const wixSession = new BrowserSession(ctx, await ctx.newPage(), ["slow-wix.test"]);
  await wixSession.goto("https://slow-wix.test/post");
  await wixSession.scroll("bottom");
  const wixSnap = await wixSession.snapshot();
  assert.ok(wixSnap.elements.some((el) => /Write a comment/i.test(el.name)), "slow Wix comment trigger mounted after dynamic wait");

  const plainSession = new BrowserSession(ctx, await ctx.newPage(), ["plain-fast.test"]);
  await plainSession.goto("https://plain-fast.test/");
  const t0 = Date.now();
  await plainSession.scroll("bottom");
  assert.ok(Date.now() - t0 < 2500, "plain page without lazy comment hints finishes quickly");
  await ctx.close();
});

test("COLLECT exposes opacity:0 and sr-only custom radio/checkbox controls while skipping hidden modals", async () => {
  const ctx = await browser.newContext();
  const html = `<!doctype html><html><body>
    <div>
      <input type="radio" id="c1" name="kind" style="opacity:0;width:133px;height:36px;display:block">
      <label for="c1" style="display:inline-block;width:95px;height:18px">Design tool</label>
    </div>
    <label style="display:inline-flex;align-items:center;gap:6px">
      <input type="checkbox" id="c2" style="width:1px;height:1px;opacity:0;position:absolute">
      <span>Accept Terms</span>
    </label>
    <div style="display:none">
      <input type="radio" id="h1" name="hidden_kind">
      <label for="h1">Hidden Option</label>
    </div>
  </body></html>`;
  await ctx.route("https://choices.test/**", (route) => route.fulfill({ contentType: "text/html", body: html }));
  const session = new BrowserSession(ctx, await ctx.newPage(), ["choices.test"]);
  await session.goto("https://choices.test/");
  const snap = await session.snapshot();

  const radio = snap.elements.find((e) => e.tag === "input" && e.type === "radio" && e.name.includes("Design tool"));
  const checkbox = snap.elements.find((e) => e.tag === "input" && e.type === "checkbox" && e.name.includes("Accept Terms"));
  const hidden = snap.elements.find((e) => e.name.includes("Hidden Option"));
  assert.ok(radio, "opacity:0 Tally-style radio input is collected with label name");
  assert.ok(checkbox, "1x1 sr-only checkbox input is collected with wrapper label name");
  assert.equal(hidden, undefined, "controls inside display:none containers stay hidden");

  await session.click(radio.ref);
  await session.check(checkbox.ref, true);
  assert.equal(await session.page.locator("#c1").isChecked(), true);
  assert.equal(await session.page.locator("#c2").isChecked(), true);
  await ctx.close();
});

test("ego-iframe-parser extracts non-noise cross-origin iframe controls/text and recovers shifted refs", async () => {
  const { parseEgoIframeSnapshot, findMatchingEgoRef } = await import("./ego-iframe-parser.mjs");
  const sample = `
[p1 "Add Your Community" | space "s"(1): 1 managed]
  button [ref=7]
  iframe [ref=40, url=https://www.google.com/recaptcha/api2/anchor?k=123]
    checkbox "I'm not a robot" [ref=41]
  iframe [ref=46, url=https://docs.google.com/forms/d/e/abc/viewform?embedded=true]
    root "Submit a Community to the Hive Index"
      heading
        text "Submit a Community to the Hive Index"
      text "- Submit legit communities and not followings/newsletters/podcasts/products"
      textbox "Name of your community *" [ref=50]
      radiobutton "Yes" [ref=60]
      radiobutton "No" [ref=61]
      radiobutton "Yes" [ref=98]
      checkbox "Forum" [ref=81, checked]
      anchor [ref=47, loc=href:http://thehiveindex.com/, url=http://thehiveindex.com/]
        text "thehiveindex.com"
      button [ref=102]
        text "提交"
  `;
  const parsed = parseEgoIframeSnapshot(sample, { startFrameIndex: 1 });
  assert.equal(parsed.elements.some((e) => e.name.includes("not a robot")), false, "noise recaptcha iframe is skipped");
  assert.match(parsed.iframeText, /\[内嵌子框 docs\.google\.com\]/);
  assert.match(parsed.iframeText, /not followings\/newsletters\/podcasts\/products/);

  const nameInput = parsed.elements.find((e) => e.name === "Name of your community *" && e.tag === "input");
  const secondYes = parsed.elements.filter((e) => e.name === "Yes" && e.type === "radio")[1];
  const forumCheck = parsed.elements.find((e) => e.name === "Forum" && e.type === "checkbox");
  const submitBtn = parsed.elements.find((e) => e.name === "提交" && e.tag === "button");
  const linkEl = parsed.elements.find((e) => e.tag === "a" && e.name === "thehiveindex.com");

  assert.ok(nameInput?.required);
  assert.ok(secondYes);
  assert.equal(forumCheck?.checked, true);
  assert.ok(submitBtn);
  assert.equal(linkEl?.href, "http://thehiveindex.com/");

  const secondYesMeta = parsed.metas.get(secondYes.ref)!;
  assert.equal(secondYesMeta.egoRef, "@98");
  assert.equal(secondYesMeta.egoOccurrence, 1);

  // Simulate shifted ref numbers after DOM/CDP refresh
  const shifted = sample.replace("[ref=98]", "[ref=198]").replace("[ref=60]", "[ref=160]");
  assert.equal(findMatchingEgoRef(shifted, secondYesMeta), "@198");
});

test("Playwright snapshot includes non-noise child iframe text alongside controls", async () => {
  const ctx = await browser.newContext();
  await ctx.route("https://parent.test/**", (route) =>
    route.fulfill({ contentType: "text/html", body: `<!doctype html><html><body><h1>Parent</h1><iframe src="https://child.test/form"></iframe></body></html>` }),
  );
  await ctx.route("https://child.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><body><h2>Embedded Guidelines</h2><p>Only legit communities allowed here.</p><input type="text" placeholder="Community"></body></html>`,
    }),
  );
  const session = new BrowserSession(ctx, await ctx.newPage(), ["parent.test"]);
  await session.goto("https://parent.test/");
  const snap = await session.snapshot();
  assert.match(snap.text, /\[内嵌子框 child\.test\]/);
  assert.match(snap.text, /Only legit communities allowed here/);
  assert.ok(snap.elements.some((e) => e.name === "Community" && e.tag === "input"));
  await ctx.close();
});

test("ego-iframe-parser extracts filled textbox values, redacts passwords, and maps descriptions to textarea", async () => {
  const { parseEgoIframeSnapshot } = await import("./ego-iframe-parser.mjs");
  const sample = `
[p1 "Submit" | space "s"(1): 1 managed]
  iframe [ref=10, url=https://docs.google.com/forms/d/e/xyz/viewform?embedded=true]
    textbox "Name of your community *" [ref=11]
      text "DemoSite"
    textbox "Description *" [ref=12]
      text "AI music video maker for indie artists."
    textbox "Account Password" [ref=13]
      text "MySecret123!"
    textbox "Empty Field" [ref=14]
      text "您的回答"
    button [ref=15]
      text "提交"
  `;
  const parsed = parseEgoIframeSnapshot(sample, { startFrameIndex: 1 });
  const nameEl = parsed.elements.find((e) => e.name === "Name of your community *");
  const descEl = parsed.elements.find((e) => e.name === "Description *");
  const pwdEl = parsed.elements.find((e) => e.name === "Account Password");
  const emptyEl = parsed.elements.find((e) => e.name === "Empty Field");
  const submitBtn = parsed.elements.find((e) => e.tag === "button" && e.name === "提交");

  assert.equal(nameEl?.value, "DemoSite");
  assert.equal(descEl?.tag, "textarea");
  assert.equal(descEl?.value, "AI music video maker for indie artists.");
  assert.equal(pwdEl?.value, "(已填写)");
  assert.equal(emptyEl?.value, undefined);
  assert.ok(submitBtn);
});

test("DETECT_CAPTCHAS spots invisible Turnstile only while response token is empty", async () => {
  const ctx = await browser.newContext();
  await ctx.route("https://turnstile.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><body>
        <form>
          <div data-ts="1"></div>
          <input type="hidden" name="cf-turnstile-response" value="">
          <button type="submit">Submit</button>
        </form>
      </body></html>`,
    }),
  );
  const session = new BrowserSession(ctx, await ctx.newPage(), ["turnstile.test"]);
  await session.goto("https://turnstile.test/");
  const snapEmpty = await session.snapshot();
  assert.ok(snapEmpty.captchas?.some((c) => /Cloudflare Turnstile/i.test(c)));

  await session.page.evaluate(() => {
    (document.querySelector("input[name='cf-turnstile-response']") as HTMLInputElement).value = "0.validTurnstileResponseTokenValue123456";
  });
  const snapSolved = await session.snapshot();
  assert.equal(snapSolved.captchas?.length ?? 0, 0);
  await ctx.close();
});

test("network-capture parses CDP submit requests, extracts keys safely, redacts responses, and assesses direct API", async () => {
  const {
    extractRequestFieldKeys,
    sanitizeResponsePreview,
    parseCdpSubmitRequests,
    formatApiEndpointNote,
  } = await import("./network-capture.mjs");

  const keys = extractRequestFieldKeys(
    JSON.stringify({ name: "DemoSite", url: "https://demo-site.com", _csrf_token: "sec123", "cf-turnstile-response": "tok" }),
    "application/json",
  );
  assert.deepEqual(keys.fieldKeys, ["name", "url", "_csrf_token", "cf-turnstile-response"]);
  assert.equal(keys.hasCsrfOrNonce, true);
  assert.equal(keys.hasCaptchaField, true);

  const preview = sanitizeResponsePreview(
    JSON.stringify({ code: 0, msg: "Submitted for user@secret.io token=abc123456", id: 987654321 }),
    "application/json",
  );
  assert.doesNotMatch(preview, /user@secret\.io|abc123456|987654321/);
  assert.match(preview, /"code":0/);

  const parsed = parseCdpSubmitRequests([
    {
      method: "Network.requestWillBeSent",
      params: {
        requestId: "r-noise",
        type: "Fetch",
        request: { method: "POST", url: "https://www.google-analytics.com/g/collect", headers: {}, postData: "x=1" },
      },
    },
    {
      method: "Network.requestWillBeSent",
      params: {
        requestId: "r-ok",
        type: "Fetch",
        request: {
          method: "POST",
          url: "https://dir.test/api/submit?token=secret123",
          headers: { "Content-Type": "application/json" },
          postData: JSON.stringify({ name: "DemoSite", url: "https://demo-site.com" }),
        },
      },
    },
    {
      method: "Network.responseReceived",
      params: { requestId: "r-ok", response: { status: 200, mimeType: "application/json" } },
    },
    {
      method: "Network.loadingFinished",
      params: { requestId: "r-ok" },
    },
    {
      method: "Network.requestWillBeSent",
      params: {
        requestId: "r-pend",
        type: "XHR",
        request: { method: "POST", url: "https://dir.test/api/pending", headers: {}, postData: "a=1" },
      },
    },
  ]);

  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].state, "ok");
  assert.match(parsed[0].url, /token=%5B%E5%B7%B2%E8%84%B1%E6%95%8F%5D|\[已脱敏\]/);
  assert.equal(parsed[0].fetchBodyEligible, true);
  assert.equal(parsed[1].state, "pending");

  const note = formatApiEndpointNote({ ...parsed[0], responsePreview: '{"ok":true}' }, { auth: "none", captcha: "none" });
  assert.match(note, /具备直接接口提交条件/);
});

test("Playwright BrowserSession captures POST JSON submit request during beginNetworkCapture/collectSubmitNetwork", async () => {
  const ctx = await browser.newContext();
  await ctx.route("https://api-form.test/**", async (route) => {
    const req = route.request();
    if (req.url().endsWith("/api/submit") && req.method() === "POST") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, msg: "Submission received" }),
      });
    }
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><body>
        <input id="u" placeholder="Website">
        <button id="btn" onclick="fetch('/api/submit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({website:document.getElementById('u').value,secret_token:'dont_store'})})">Submit</button>
      </body></html>`,
    });
  });

  const session = new BrowserSession(ctx, await ctx.newPage(), ["api-form.test"]);
  await session.goto("https://api-form.test/");
  const snap = await session.snapshot();
  await session.type(snap.elements.find((e) => e.name === "Website")!.ref, "https://zeta.example");
  await session.beginNetworkCapture();
  await session.click(snap.elements.find((e) => e.name === "Submit")!.ref);
  await session.wait(300);
  const captured = await session.collectSubmitNetwork();
  assert.equal(captured.length, 1);
  assert.equal(captured[0].method, "POST");
  assert.equal(captured[0].status, 200);
  assert.deepEqual(captured[0].fieldKeys, ["website", "secret_token"]);
  assert.match(captured[0].responsePreview, /Submission received/);
  assert.doesNotMatch(JSON.stringify(captured), /dont_store/);
  await ctx.close();
});

test("reconcileSessionTabs preserves pages across permission/transient errors and retries empty tab lists", async () => {
  const newState = () => ({
    pages: new Map<number, string>([[1, "p1"]]),
    labelToNum: new Map<string, number>([["p1", 1]]),
    nextNum: 2,
    activeNum: 1,
    controlInterrupted: false,
  });

  // 1) Permission prompt error keeps pages and throws formatted Chinese permission error
  const s1 = newState();
  await assert.rejects(
    reconcileSessionTabs(s1, async () => {
      throw new Error("A browser permission prompt for notifications has appeared.");
    }),
    /浏览器弹出权限弹窗/,
  );
  assert.equal(s1.pages.size, 1);
  assert.equal(s1.controlInterrupted, true);

  // 2) Transient RPC error keeps pages and returns null without clearing
  const s2 = newState();
  const transientRes = await reconcileSessionTabs(s2, async () => {
    throw new Error("socket hang up");
  });
  assert.equal(transientRes, null);
  assert.equal(s2.pages.size, 1);

  // 3) Single transient [] retries once and recovers
  const s3 = newState();
  let emptyCalls = 0;
  await reconcileSessionTabs(
    s3,
    async () => (++emptyCalls === 1 ? [] : [{ label: "p1" }]),
    { emptyRetryMs: 1, sleep: async () => undefined },
  );
  assert.equal(emptyCalls, 2);
  assert.equal(s3.pages.size, 1);

  // 4) Two consecutive [] actually clears s.pages
  const s4 = newState();
  await reconcileSessionTabs(s4, async () => [], { emptyRetryMs: 1, sleep: async () => undefined });
  assert.equal(s4.pages.size, 0);

  // 5) Unmanaged popup gets adopted and triggers onNewPage
  const s5 = newState();
  const guarded: string[] = [];
  await reconcileSessionTabs(
    s5,
    async () => [{ label: "p1" }, { page: { fake: true } }],
    {
      adopt: async () => ({ label: "p2" }),
      onNewPage: (label) => {
        guarded.push(label);
      },
    },
  );
  assert.deepEqual(guarded, ["p2"]);
  assert.equal(s5.activeNum, 2);
  assert.equal(s5.pages.get(2), "p2");
});

test("SUPPRESS_PERMISSION_PROMPTS_JS denies Notification, Permissions and Geolocation prompts inside page", async () => {
  const ctx = await browser.newContext();
  await ctx.route("https://perm-test.test/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><html><body>ok</body></html>" }),
  );
  const page = await ctx.newPage();
  await page.addInitScript({ content: SUPPRESS_PERMISSION_PROMPTS_JS });
  await page.goto("https://perm-test.test/", { waitUntil: "domcontentloaded" });

  const result = await page.evaluate(async () => {
    const notifPerm = typeof Notification !== "undefined" ? Notification.permission : "unsupported";
    let cbPerm = "unset";
    const reqPerm = typeof Notification !== "undefined"
      ? await Notification.requestPermission((v) => {
          cbPerm = v;
        })
      : "unsupported";
    const queryPerm = navigator.permissions
      ? (await navigator.permissions.query({ name: "notifications" as PermissionName })).state
      : "unsupported";
    const geoCode = await new Promise<number>((resolve) => {
      navigator.geolocation.getCurrentPosition(
        () => resolve(0),
        (err) => resolve(err.code),
      );
    });
    const clipPerm = navigator.permissions
      ? (await navigator.permissions.query({ name: "clipboard-read" as PermissionName })).state
      : "unsupported";
    let clipErrName = "none";
    if (navigator.clipboard?.readText) {
      try {
        await navigator.clipboard.readText();
      } catch (err) {
        clipErrName = (err as { name?: string })?.name ?? "error";
      }
    }
    return { notifPerm, cbPerm, reqPerm, queryPerm, geoCode, clipPerm, clipErrName };
  });

  assert.equal(result.notifPerm, "denied");
  assert.equal(result.cbPerm, "denied");
  assert.equal(result.reqPerm, "denied");
  assert.equal(result.queryPerm, "denied");
  assert.equal(result.geoCode, 1);
  assert.equal(result.clipPerm, "denied");
  assert.equal(result.clipErrName, "NotAllowedError");
  await ctx.close();
});

test("ego-iframe-parser exposes Turnstile/reCAPTCHA checkbox refs and frame kind when allowCaptcha is enabled", async () => {
  const { parseEgoIframeSnapshot, findMatchingEgoRef, detectCaptchaKindFromFrameUrl } = await import("./ego-iframe-parser.mjs");
  assert.equal(
    detectCaptchaKindFromFrameUrl("https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/0x4AAAA"),
    "Cloudflare Turnstile",
  );
  assert.equal(
    detectCaptchaKindFromFrameUrl("https://www.google.com/recaptcha/api2/anchor?ar=1&k=abc&size=invisible"),
    null,
  );

  const sample = `
[p1 "Submit A Tool" | space "s"(1): 1 managed]
  button "Submit Tool" [ref=12]
  iframe [ref=31, url=https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/0x4AAAA]
    checkbox "驗證您是人類" [ref=32]
    text "驗證您是人類"
  `;
  const parsedDefault = parseEgoIframeSnapshot(sample, { startFrameIndex: 1 });
  assert.equal(parsedDefault.elements.length, 0, "default mode keeps captcha frame filtered");

  const parsedCaptcha = parseEgoIframeSnapshot(sample, { startFrameIndex: 1, allowCaptcha: true });
  assert.equal(parsedCaptcha.elements.length, 1);
  assert.equal(parsedCaptcha.elements[0]?.ref, "f1e1");
  assert.equal(parsedCaptcha.elements[0]?.type, "checkbox");
  assert.equal(parsedCaptcha.elements[0]?.name, "驗證您是人類");
  assert.match(parsedCaptcha.iframeText, /驗證您是人類/);

  const meta = parsedCaptcha.metas.get("f1e1")!;
  const shifted = sample.replace("[ref=32]", "[ref=132]");
  assert.equal(findMatchingEgoRef(shifted, meta), "@132");
});

test("upload with stale/missing ref rejects cleanly without leaking an unhandled filechooser rejection", async () => {
  const ctx = await browser.newContext();
  await ctx.route("https://upload-leak.test/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><html><body><div>No upload input</div></body></html>" }),
  );
  const page = await ctx.newPage();
  const session = new BrowserSession(ctx, page, ["upload-leak.test"]);
  await session.goto("https://upload-leak.test/");

  let unhandled = false;
  const onUnhandled = () => {
    unhandled = true;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await assert.rejects(() => session.upload("e99", "/tmp/nonexistent-logo.png"));
    // 等待超过 filechooser 6s 超时窗口，确保没有延迟触发 unhandledRejection
    await new Promise((r) => setTimeout(r, 6300));
    assert.equal(unhandled, false, "dangling filechooser promise must not cause unhandledRejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await ctx.close();
  }
});

test("SCEditor hidden textarea sync converts iframe anchor to BBCode and collapsed combobox opens via ArrowDown fallback", async () => {
  const ctx = await browser.newContext();
  await ctx.route("https://forum-fix.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><body class="mybb">
        <form id="reply-form">
          <div id="cat" role="combobox" tabindex="0" aria-expanded="false" aria-haspopup="listbox">Choose category</div>
          <ul id="opts" role="listbox" style="display:none"><li role="option" data-val="design">Figma Design</li></ul>
          <div class="sceditor-container">
            <iframe id="ed" src="about:blank"></iframe>
            <textarea id="message" name="message" style="display:none"></textarea>
          </div>
          <button type="submit">Post Reply</button>
        </form>
        <script>
          const f = document.getElementById("ed");
          f.contentDocument.open();
          f.contentDocument.write('<html><body contenteditable="true"></body></html>');
          f.contentDocument.close();
          const cat = document.getElementById("cat");
          const opts = document.getElementById("opts");
          // 模拟普通点击不展开、仅键盘 ArrowDown 才展开的自定义下拉框
          cat.addEventListener("keydown", (e) => {
            if (e.key === "ArrowDown") {
              cat.setAttribute("aria-expanded", "true");
              opts.style.display = "block";
            }
          });
        </script>
      </body></html>`,
    }),
  );

  const session = new BrowserSession(ctx, await ctx.newPage(), ["forum-fix.test"]);
  await session.goto("https://forum-fix.test/");
  const snap = await session.snapshot();

  // 1) 自定义 combobox 点击触发 ArrowDown 兜底展开选项
  const catEl = snap.elements.find((e) => e.role === "combobox")!;
  await session.click(catEl.ref);
  const afterClick = await session.snapshot();
  assert.ok(afterClick.elements.some((e) => e.role === "option" && e.name.includes("Figma Design")), "combobox must open via keyboard fallback");

  // 2) SCEditor iframe 写入超链接后自动将 BBCode 同步到隐藏 <textarea name="message">
  const iframeBody = afterClick.elements.find((e) => /^f\d+e\d+$/.test(e.ref))!;
  await session.insertLinkedHtml(
    iframeBody.ref,
    'Great guitar discussion, check <a href="https://zeta.example/demo">Zeta Demo</a> for notes.',
    "Great guitar discussion, check Zeta Demo for notes.",
    "https://zeta.example/demo",
  );
  await session.beginNetworkCapture();
  const syncedVal = await session.evalString<string>(`(() => document.getElementById("message").value)()`);
  assert.match(syncedVal, /\[url=https:\/\/zeta\.example\/demo\]Zeta Demo\[\/url\]/, "SCEditor hidden textarea must receive synced BBCode link");
  await ctx.close();
});
