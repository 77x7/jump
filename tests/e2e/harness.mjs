/**
 * Shared setup for the browser checks: a throwaway profile with the built
 * extension, local test sites (*.test), and readers for the closed palette.
 */
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
export const artifactDir = path.resolve(process.env.ARTIFACTS ?? path.join(here, "artifacts"));
mkdirSync(artifactDir, { recursive: true });
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(read, timeout = 4000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value || Date.now() > end) return value;
    await sleep(40);
  }
}

function chromiumExecutable() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = path.join(os.homedir(), ".cache/ms-playwright");
  const revision = readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))[0];
  return path.join(cache, revision, "chrome-linux64/chrome");
}

/** Test sites. `requests` records every request with its referrer. */
async function startSites() {
  const requests = [];
  const server = createServer((request, response) => {
    const host = request.headers.host.split(":")[0];
    const url = new URL(request.url, `http://${host}`);
    requests.push({ host, path: url.pathname, referrer: request.headers.referer ?? "" });
    if (url.pathname === "/icon.svg") {
      const hue = [...host].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 360, 7);
      response.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" });
      return response.end(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="hsl(${hue} 70% 50%)"/></svg>`);
    }
    if (url.pathname === "/sw.js") {
      response.writeHead(200, { "content-type": "text/javascript" });
      return response.end(`const seen=[];oninstall=()=>skipWaiting();onactivate=(e)=>e.waitUntil(clients.claim());
        onfetch=(e)=>{seen.push(e.request.url)};onmessage=(e)=>e.source.postMessage(seen)`);
    }
    const title = url.searchParams.get("t") ?? host;
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><html lang="en"><title>${title}</title><link rel="icon" href="/icon.svg">
      <style>body{font:18px sans-serif;margin:40px}</style><h1>${title}</h1><p>${"Words on the page. ".repeat(30)}</p>
      <input id="field"><main id="box">full screen<iframe id="frame" srcdoc="frame" allowfullscreen></iframe></main>
      <dialog id="dialog"><p>Modal dialog</p><input id="inner"></dialog>
      <div id="shadow"></div><script>
        window.keys=[];addEventListener("keydown",(e)=>keys.push(e.key),true);
        const root=document.getElementById("shadow").attachShadow({mode:"closed"});
        root.innerHTML="<dialog><p>Shadow dialog</p><input></dialog>";
        window.openShadowDialog=()=>root.querySelector("dialog").showModal();
        ${url.searchParams.has("sw") ? 'navigator.serviceWorker.register("/sw.js")' : ""}
      </script></html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const site = (name, title = name, query = "") => `http://${name}.test:${port}/?t=${encodeURIComponent(title)}${query}`;
  return { server, requests, site, port };
}

export async function launch({ args = [], size = [1280, 800] } = {}) {
  const repoRoot = path.resolve(here, "..", "..");
  const extensionDir = path.resolve(process.env.EXT_DIST ?? path.join(repoRoot, "dist"));
  const sites = await startSites();
  const profile = mkdtempSync(path.join(os.tmpdir(), "jump-e2e-"));
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: chromiumExecutable(),
    headless: false,
    viewport: null,
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`,
      `--window-size=${size.join(",")}`, "--host-resolver-rules=MAP *.test 127.0.0.1", ...args],
  });
  const worker = async () => waitFor(() => context.serviceWorkers().find((entry) => entry.url().endsWith("/assets/background.js")), 10000);
  const first = await worker();
  const id = first.url().split("/")[2];
  const welcome = await waitFor(() => context.pages().find((page) => page.url().endsWith("/welcome.html")), 3000);
  const command = async (name) => (await worker()).evaluate((value) => chrome.commands.onCommand.dispatch(value), name);

  /** The palettes in a page: `rows` of the open one, `images` of all. */
  async function palette(page) {
    const session = await context.newCDPSession(page);
    const { root } = await session.send("DOM.getDocument", { depth: -1, pierce: true });
    await session.detach();
    const result = { open: false, hosts: 0, rows: [], selected: undefined, value: undefined, images: [], hostParent: undefined, ids: {} };
    const attribute = (node, name) => {
      const index = (node.attributes ?? []).indexOf(name);
      return index < 0 ? undefined : node.attributes[index + 1];
    };
    const text = (node) => (node.nodeValue ?? "") + (node.children ?? []).map(text).join(" ");
    const walk = (node, inside, showing, parent) => {
      const isOpen = attribute(node, "id") === "jump-command-palette" || attribute(node, "class") === "palette-popup";
      const isHost = isOpen || (attribute(node, "class") ?? "").includes("jump-standby");
      if (isHost) result.hosts += 1;
      if (isOpen) Object.assign(result, { open: true, hostParent: parent?.nodeName });
      const within = inside || isHost;
      const shown = showing || isOpen;
      if (within && node.nodeName === "IMG") result.images.push(attribute(node, "src"));
      if (shown && attribute(node, "role") === "option") {
        const label = text(node).replace(/\s+/g, " ").trim();
        if (attribute(node, "aria-selected") === "true") result.selected = label;
        result.rows.push(label);
      }
      for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) walk(child, within, shown, node);
    };
    walk(root, false, false);
    return result;
  }

  async function press(page, ...keys) {
    for (const key of keys) {
      await page.keyboard.press(key);
      await sleep(60);
    }
  }

  /** Allow the extension in private windows, which reloads it. */
  async function allowIncognito() {
    const page = await context.newPage();
    await page.goto("chrome://extensions/");
    await page.evaluate(async (extensionId) => {
      await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
      await chrome.management.setEnabled(extensionId, true);
      await chrome.developerPrivate.updateExtensionConfiguration({ extensionId, incognitoAccess: true });
    }, id);
    await sleep(1200);
    await page.close();
  }

  async function close() {
    await context.close().catch(() => undefined);
    sites.server.closeAllConnections();
    sites.server.close();
    rmSync(profile, { recursive: true, force: true });
  }
  return { context, worker, command, palette, press, allowIncognito, close, id, welcome, ...sites };
}

/** Runs one browser check file: collects results, enforces a time limit, sets the exit code. */
export async function run(options, body, limit = 55000) {
  const checks = [];
  const check = (name, ok, detail = "") => {
    checks.push(Boolean(ok));
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === "" || ok ? "" : `  [${typeof detail === "string" ? detail : JSON.stringify(detail)}]`}`);
  };
  const timer = setTimeout(() => {
    console.log(`FAIL  time limit of ${limit / 1000} s`);
    process.exit(1);
  }, limit);
  const browser = await launch(options);
  try {
    await body(browser, check);
  } catch (error) {
    check("ran to the end", false, String(error).slice(0, 600));
  } finally {
    await browser.close();
    clearTimeout(timer);
  }
  const passed = checks.filter(Boolean).length;
  console.log(`RESULT: ${passed === checks.length ? "PASS" : "FAIL"} (${passed}/${checks.length} checks)`);
  process.exit(passed === checks.length ? 0 : 1);
}
export { writeFileSync };
