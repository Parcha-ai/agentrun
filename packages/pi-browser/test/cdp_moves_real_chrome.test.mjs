// scroll, wait and back on a real Chrome over pages of a local site (CHROME_PATH, or /usr/bin/google-chrome; skipped
// without one, and failed instead under AGENTRUN_REQUIRE_LOCAL_CHROME=1): each scroll direction, an inner panel by id and
// as a page's main panel, a page that grows as it is scrolled, a wait ended by a stop and by a person's take-over, and back
// across documents, in a single-page app, with no earlier page, in a tab a link opened, and to a form's result.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { createDrivingGates } from "../dist/core/driving.js";
import { drivingGuarded } from "../dist/core/driving-guard.js";
import { cdpDriver } from "../dist/driver/cdp.js";
import { pageTools } from "../dist/index.js";
import { callOf, portOf } from "./fixtures/page-call.mjs";
import { CHROME, NO_CHROME } from "./fixtures/local-chrome.mjs";
import { scratch } from "./fixtures/scratch.mjs";

const OPTIONS = { skip: NO_CHROME, timeout: 90_000 };
const doc = (title, body, style = "body{margin:0}") => `<!doctype html><title>${title}</title><style>${style}</style>${body}`;
const SHELL = "html,body{margin:0;height:100%;overflow:hidden}";
const PAGES = {
  "/one": doc("One", `<h1>One</h1><a href="/two">Two</a> <a href="/two" target="_blank">New tab</a> <a href="/late" target="_blank">Late tab</a>`),
  // A page its server answers after a second, that asks for the rest of itself at once.
  "/late": doc("Late", `<h1>Late</h1><p id="rest"></p><script>fetch("/rest").then(()=>{rest.textContent="All of it"})</script>`),
  "/two": doc("Two", `<h1>Two</h1><button>Here</button>`),
  "/long": doc("Long", `<button>Top</button><div style="height:5000px"></div>`, "html{scroll-behavior:smooth}body{margin:0}"),
  "/short": doc("Short", `<p>All of it.</p>`),
  // A page that asks for more a moment after its end comes into view, each time.
  "/feed": doc("Feed", `<div id="feed" style="height:3000px"></div><script>let busy=false;addEventListener("scroll",()=>{if(busy||innerHeight+scrollY<document.documentElement.scrollHeight-10)return;busy=true;setTimeout(async()=>{await fetch("/more");feed.style.height=feed.offsetHeight+1000+"px";busy=false},150)})</script>`),
  // The same page with slow frames: it hears of a scroll at its next one.
  "/slow-feed": doc("Slow feed", `<div id="feed" style="height:3000px"></div><script>const slow=()=>{for(const end=performance.now()+400;performance.now()<end;);requestAnimationFrame(slow)};requestAnimationFrame(slow);let busy=false;addEventListener("scroll",()=>{if(busy||innerHeight+scrollY<document.documentElement.scrollHeight-10)return;busy=true;setTimeout(async()=>{await fetch("/more");feed.style.height=feed.offsetHeight+1000+"px";busy=false},150)})</script>`),
  // A page whose end asks for more half a second after it is scrolled to: later than the quiet after a scroll.
  "/late-ask": doc("Late ask", `<div id="feed" style="height:3000px"></div><script>addEventListener("scroll",()=>setTimeout(async()=>{await fetch("/more");feed.style.height="4000px"},500),{once:true})</script>`),
  // The same, but it asks at once and draws what it got half a second after the answer.
  "/late-draw": doc("Late draw", `<div id="feed" style="height:3000px"></div><script>addEventListener("scroll",async()=>{await fetch("/more");setTimeout(()=>{feed.style.height="4000px"},500)},{once:true})</script>`),
  // A page that opens a dialog as it is scrolled, and tells its server once it has loaded.
  "/asks": doc("Asks", `<div style="height:3000px"></div><script>addEventListener("scroll",()=>alert("Seen"),{once:true});addEventListener("load",()=>fetch("/shown",{method:"POST"}))</script>`),
  // An app's shell: the document does not scroll; a list beside a larger main panel.
  "/app": doc("App", `<div style="display:flex;height:100%"><div id="side" style="width:200px;overflow:auto"><button>Item</button><div style="height:4000px"></div></div><div id="main" aria-label="Results" style="flex:1;overflow:auto"><button>Result</button><div style="height:6000px"></div></div></div>`, SHELL),
  // A chat kept at its newest message: its scrollTop counts down from 0 at its bottom.
  "/chat": doc("Chat", `<div id="chat" style="display:flex;flex-direction:column-reverse;height:100%;overflow:auto"><div style="flex:none;height:4000px"></div></div>`, SHELL),
  // A web component's list, in an open shadow root beside the middle of the screen.
  "/shadow": doc("Shadow", `<div id="host" style="width:200px;height:100%"></div><script>host.attachShadow({mode:"open"}).innerHTML='<div id="list" style="height:100%;overflow:auto"><div style="height:4000px"></div></div>'</script>`, SHELL),
  "/framed": doc("Framed", `<iframe src="/long" style="border:0;width:100%;height:100%"></iframe>`, SHELL),
  "/spa": doc("Spa", `<h1 id="view">List</h1><button onclick="history.pushState({},'','/spa/item');view.textContent='Item'">Open</button><script>addEventListener("popstate",()=>{view.textContent=location.pathname==="/spa"?"List":"Item"})</script>`),
  "/form": doc("Form", `<form method="post" action="/sent"><button>Send</button></form>`),
  "/form-unkept": doc("Form", `<form method="post" action="/sent-unkept"><button>Send</button></form>`),
};

async function site(t) {
  const posts = [];
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://x");
    res.setHeader("content-type", "text/html");
    if (req.method === "POST") posts.push(pathname);
    if (pathname.startsWith("/sent")) {
      if (pathname === "/sent-unkept") res.setHeader("cache-control", "no-store");
      return res.end(doc("Sent", `<h1>Sent once</h1><a href="/two">Two</a>`));
    }
    if (pathname === "/late" || pathname === "/rest") return void setTimeout(() => res.end(PAGES[pathname] ?? ""), 1_000);
    return res.end(PAGES[pathname] ?? "");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }), { timeout: 30_000 });
  return { base: `http://127.0.0.1:${server.address().port}`, posts };
}

/** A real Chrome on its blank page, or on the site's page `first`, the driver on it, and the local site. */
async function open(t, first) {
  const { base, posts } = await site(t);
  const root = await scratch(t, "cdpm-", "/tmp");
  const profile = path.join(root, "profile");
  const tmp = path.join(root, "t");
  await mkdir(tmp);
  const chrome = spawn(CHROME, ["--headless=new", "--no-first-run", "--no-default-browser-check", "--password-store=basic", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", first ? `${base}${first}` : "about:blank"], { stdio: "ignore", detached: true, env: { ...process.env, TMPDIR: tmp } }); // key-gate: loopback-rule a test Chrome's DevTools socket
  t.after(async () => {
    try { process.kill(-chrome.pid, "SIGKILL"); } catch { /* gone */ }
    await new Promise((resolve) => (chrome.exitCode !== null || chrome.signalCode !== null ? resolve() : chrome.once("exit", resolve)));
  }, { timeout: 30_000 });
  let at;
  for (const end = Date.now() + 20_000; Date.now() < end && !at; await new Promise((r) => setTimeout(r, 100))) {
    const [port, browserPath] = (await readFile(path.join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n");
    if (/^\d+$/.test(port ?? "") && browserPath) at = `ws://127.0.0.1:${port}${browserPath.trim()}`; // key-gate: loopback-rule a test Chrome's DevTools socket
  }
  assert.ok(at, "Chrome opened its debugging port");
  const driver = await cdpDriver()({ sdkCdpUrl: at });
  t.after(() => driver.close(), { timeout: 30_000 });
  const run = (...actions) => driver.run({ actions });
  return { driver, base, posts, run, goto: (to) => run({ op: "goto", url: `${base}${to}` }) };
}

const idIn = (shot, role, name) => {
  const found = new RegExp(`\\[(\\d+-\\d+)\\] ${role} "${name}"`).exec(shot);
  assert.ok(found, `the snapshot shows a ${role} "${name}":\n${shot}`);
  return found[1];
};
const clickOn = async ({ driver, run }, role, name) => run({ op: "click", id: idIn(await driver.snapshot(), role, name) });

test("a real Chrome: scroll moves a screen, to the bottom and to the top, with no snapshot and at once under smooth scrolling, and says where it ended", OPTIONS, async (t) => {
  const { run, goto } = await open(t);
  await goto("/long");
  const down = await run({ op: "scroll", to: "down" });
  const [, at] = /^\[ok\] scroll down -> the page is now (\d+) px down, \d+ px more below; the page did not grow$/.exec(down) ?? assert.fail(down);
  assert.ok(Number(at) > 300, down);
  assert.match(await run({ op: "scroll", to: "down" }), new RegExp(`is now ${Number(at) * 2} px down`));
  assert.match(await run({ op: "scroll", to: "up" }), new RegExp(`is now ${at} px down`));
  assert.match(await run({ op: "scroll", to: "bottom" }), /the page is now at the bottom, \d{4} px down; the page did not grow$/);
  assert.match(await run({ op: "scroll", to: "down" }), /the page did not move: it is at the bottom/);
  assert.match(await run({ op: "scroll", to: "top" }), /the page is now at the top, \d{4} px more below/);
  await goto("/short");
  assert.equal(await run({ op: "scroll", to: "down" }), "[ok] scroll down -> nothing moved: nothing on this page scrolls");
});

test("a real Chrome: bottom goes to a growing page's bottom once and says the page grew", OPTIONS, async (t) => {
  const { run, goto } = await open(t);
  for (const page of ["/feed", "/slow-feed"]) {
    await goto(page);
    assert.match(await run({ op: "scroll", to: "bottom" }), /the page is now \d+ px down, 1000 px more below; the page grew by 1000 px$/, page);
  }
});

for (const [page, how] of [["/late-ask", "asks for more"], ["/late-draw", "draws what it got"]]) {
  test(`a real Chrome: bottom says a page grew that ${how} later than the quiet after the scroll`, OPTIONS, async (t) => {
    const { run, goto } = await open(t);
    await goto(page);
    assert.match(await run({ op: "scroll", to: "bottom" }), /the page is now \d+ px down, 1000 px more below; the page grew by 1000 px$/);
  });
}

test("a real Chrome: bottom says soon that a page which does not grow did not", OPTIONS, async (t) => {
  const { run, goto } = await open(t);
  await goto("/long");
  const from = Date.now();
  assert.match(await run({ op: "scroll", to: "bottom" }), /the page is now at the bottom, \d{4} px down; the page did not grow$/);
  const took = Date.now() - from;
  t.diagnostic(`a page that does not grow: ${took} ms`);
  assert.ok(took < 2_500, `${took} ms`);
});

test("a real Chrome: a page the driver has just come to may open a dialog as it is scrolled", OPTIONS, async (t) => {
  const { run, posts } = await open(t, "/asks");
  for (const end = Date.now() + 20_000; !posts.includes("/shown") && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(posts.includes("/shown"), "the page has loaded");
  const from = Date.now();
  assert.match(await run({ op: "scroll", to: "bottom" }), /the page is now at the bottom, \d{4} px down; the page did not grow/);
  assert.ok(Date.now() - from < 15_000, `the dialog held it ${Date.now() - from} ms`);
});

test("a real Chrome: an id scrolls the panel that holds it; with none, a document that does not scroll leaves it to the main panel, a frame's and a reversed one's too", OPTIONS, async (t) => {
  const { driver, run, goto } = await open(t);
  await goto("/app");
  const shot = await driver.snapshot();
  const item = idIn(shot, "button", "Item");
  assert.match(await run({ op: "scroll", to: "down", id: item }), new RegExp(`^\\[ok\\] scroll down at \\[${item}\\] -> the panel \\(div "side"\\) is now \\d+ px down, \\d+ px more below; the panel did not grow$`));
  assert.match(await run({ op: "scroll", to: "bottom" }), /^\[ok\] scroll bottom -> the panel \(div "Results"\) is now at the bottom/);
  // The ids still stand after a scroll.
  assert.match(await run({ op: "scroll", to: "top", id: item }), /the panel \(div "side"\) is now at the top/);
  await goto("/chat");
  assert.match(await run({ op: "scroll", to: "up" }), /the panel \(div "chat"\) is now \d+ px down, \d+ px more below/);
  assert.match(await run({ op: "scroll", to: "top" }), /is now at the top/);
  assert.match(await run({ op: "scroll", to: "bottom" }), /is now at the bottom/);
  await goto("/shadow");
  assert.match(await run({ op: "scroll", to: "bottom" }), /the panel \(div "list"\) is now at the bottom/);
  await goto("/framed");
  assert.match(await run({ op: "scroll", to: "down" }), /the panel \(frame\) is now \d+ px down/);
  const top = idIn(await driver.snapshot(), "button", "Top");
  assert.match(await run({ op: "scroll", to: "bottom", id: top }), /the panel \(frame\) is now at the bottom/);
});

test("a real Chrome: a wait runs its seconds; a stop and a person's take-over each end it within about a second", OPTIONS, async (t) => {
  const { driver, run, goto } = await open(t);
  await goto("/one");
  const from = Date.now();
  assert.equal(await run({ op: "wait", seconds: 1 }), "[ok] wait 1 s -> no change");
  assert.ok(Date.now() - from >= 1000);
  for (const end of ["stop", "take-over"]) {
    const gates = createDrivingGates();
    const stop = new AbortController();
    let ended;
    setTimeout(() => { ended = Date.now(); if (end === "stop") stop.abort(); else gates("ar-run-1-1").take(); }, 500);
    const out = await drivingGuarded(pageTools(), gates).run({ actions: [{ op: "wait", seconds: 20 }] }, portOf(driver), callOf({ signal: stop.signal }));
    assert.ok(Date.now() - ended < 1500, `${end}: ended ${Date.now() - ended} ms later`);
    assert.equal(JSON.parse(out.content[0].text).code, end === "stop" ? "aborted" : "refused", out.content[0].text);
    gates("ar-run-1-1").end();
  }
});

test("a real Chrome: back returns across documents and drops the old ids; with no earlier page it is refused and the page stays", OPTIONS, async (t) => {
  const own = await open(t);
  const { driver, base, run, goto } = own;
  await assert.rejects(run({ op: "back" }), /There is no earlier page in this tab/);
  await goto("/one");
  await assert.rejects(run({ op: "back" }), { message: "There is no earlier page in this tab, so back left the page where it is." });
  assert.equal(await driver.url(), `${base}/one`, "never the blank starting page");
  await clickOn(own, "link", "Two");
  const here = idIn(await driver.snapshot(), "button", "Here");
  assert.equal(await run({ op: "back" }), `[ok] back -> navigated to ${base}/one`);
  assert.match((await driver.page()).text, /One/);
  await assert.rejects(run({ op: "click", id: here }), /No hydrated snapshot exists/);
  await clickOn(own, "link", "Two");
});

test("a real Chrome: back works within a single-page app, and then past it", OPTIONS, async (t) => {
  const own = await open(t);
  const { driver, base, run, goto } = own;
  await goto("/one");
  await goto("/spa");
  await clickOn(own, "button", "Open");
  assert.match((await driver.page()).text, /Item/);
  assert.equal(await run({ op: "back" }), `[ok] back -> navigated to ${base}/spa`);
  assert.match((await driver.page()).text, /List/);
  assert.equal(await run({ op: "back" }), `[ok] back -> navigated to ${base}/one`);
});

test("a real Chrome: back in a tab a link opened is refused with the opener's address", OPTIONS, async (t) => {
  const own = await open(t);
  const { driver, base, run, goto } = own;
  await goto("/one");
  assert.match(await clickOn(own, "link", "New tab"), /the page opened a new tab; now driving it/);
  await assert.rejects(run({ op: "back" }), (error) => error.failure.code === "refused" && error.message.includes(`Another tab opened this one, from ${base}/one: to return to that page, open it with a goto action.`));
  assert.equal(await driver.url(), `${base}/two`);
});

test("a real Chrome: a tab a link opened is told with its address and shown with its page, its server slow to answer", OPTIONS, async (t) => {
  const own = await open(t);
  const { driver, base, goto } = own;
  await goto("/one");
  assert.match(await clickOn(own, "link", "Late tab"), new RegExp(`now driving it: ${base}/late\\.`));
  assert.match((await driver.page()).text, /Late[^]*All of it/, "with what it asked for as it loaded");
});

test("a real Chrome: back to a form's result shows the browser's copy, or says it has none; the form is never sent again", OPTIONS, async (t) => {
  const own = await open(t);
  const { driver, base, posts, run, goto } = own;
  await goto("/form");
  await clickOn(own, "button", "Send");
  await clickOn(own, "link", "Two");
  assert.equal(await run({ op: "back" }), `[ok] back -> navigated to ${base}/sent`);
  assert.match((await driver.page()).text, /Sent once/);
  assert.deepEqual(posts, ["/sent"]);
  await goto("/form-unkept");
  await clickOn(own, "button", "Send");
  await goto("/two");
  await assert.rejects(run({ op: "back" }), /the browser could not show it\. If it was the result of a submitted form, the form was not sent again/);
  assert.deepEqual(posts, ["/sent", "/sent-unkept"]);
});
