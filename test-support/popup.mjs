import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
  .find((path) => path && existsSync(path));

export async function runPopupFixture(bootstrap, page) {
  const files = new Map();
  for (const file of [
    "src/popup.html", "src/popup.css", "src/popup.js", "assets/logo.svg", "src/background.js",
    "src/lib/browser.js", "src/lib/article.js", "src/lib/settings.js", "src/lib/ui-i18n.js",
    "src/lib/library.js", "src/lib/cache.js", "src/lib/providers.js", "src/lib/install-id.js"
  ]) {
    files.set(`/${file}`, await readFile(new URL(`../${file}`, import.meta.url), "utf8"));
  }
  files.set("/src/popup.html", files.get("/src/popup.html").replace('<script type="module"', `<script>${bootstrap}</script><script type="module"`));
  files.set("/", page);
  let finishPage;
  const server = createServer((request, response) => {
    const path = new URL(request.url, "http://localhost").pathname;
    if (path === "/done" && request.method === "POST") {
      finishPage?.();
      response.end();
      return;
    }
    const body = files.get(path);
    response.writeHead(body === undefined ? 404 : 200, { "Content-Type": path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : path.endsWith(".svg") ? "image/svg+xml" : "text/html; charset=utf-8" });
    if (path === "/") {
      // Hold the load event until the fixture finishes. Chrome's virtual clock
      // can exhaust all the timers before a real Web Locks callback runs.
      response.write(body);
      finishPage = () => response.end();
      response.setTimeout(10000, finishPage);
    } else response.end(body || "Not found");
  });
  const directory = await mkdtemp(join(tmpdir(), "hncn-popup-"));
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const { stdout } = await promisify(execFile)(chrome, [
      "--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-sync", "--force-prefers-reduced-motion",
      `--user-data-dir=${join(directory, "profile")}`, "--window-size=1000,1000",
      "--dump-dom", `http://127.0.0.1:${server.address().port}/`
    ], { timeout: 30000, maxBuffer: 1024 * 1024 });
    assert.ok(stdout.includes('data-hncn-test="passed"'), stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1] || "Browser checks did not finish");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
}
