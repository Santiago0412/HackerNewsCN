import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
  .find((path) => path && existsSync(path));

function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `Missing function ${name}`);
  const next = source.slice(start + 1).search(/\n(?:async )?function /);
  return next === -1 ? source.slice(start) : source.slice(start, start + 1 + next);
}

test("UI rendering treats HTML-like content as text without HTML injection APIs", { skip: !chrome && "Set CHROME_PATH to run browser security checks" }, async () => {
  const popup = await readFile(new URL("../src/popup.js", import.meta.url), "utf8");
  const options = await readFile(new URL("../src/options.js", import.meta.url), "utf8");
  const content = await readFile(new URL("../src/content.js", import.meta.url), "utf8");
  const background = await readFile(new URL("../src/background.js", import.meta.url), "utf8");
  const popupFunctions = ["createTextElement", "createOriginalDetails", "createActionIcon", "updateOnboardingGuide", "renderArticleBody", "renderComment", "createBookmarkButton", "createDetailActions"]
    .map((name) => functionSource(popup, name)).join("\n");
  const toolbar = content.slice(content.indexOf("  function addToolbar()"), content.indexOf("  function collectTitles()"));
  const directory = await mkdtemp(join(tmpdir(), "hncn-dom-security-"));
  try {
    const file = join(directory, "fixture.html");
    await writeFile(file, `<!doctype html><meta charset="utf-8">
      <div id="onboardingCustomProvider"></div><div id="onboardingKeyOptional"></div>
      <select id="onboardingModel"><option value="0">One</option><option value="1">Two</option><option value="2">Three</option></select>
      <div id="onboardingGuide"></div><div id="articleContent"></div><div id="comments"></div>
      <div id="customProviderFields"></div><div id="apiKeyOptional"></div><div id="keyGuide"></div>
      <div id="privacyNote"></div><input id="apiKey"><span class="pagetop"></span>
      <p data-hncn-translate-id="security-source">An original paragraph with enough text to translate safely.</p>
      <pre id="result"></pre><script>
      try {
        const check = (condition, message) => { if (!condition) throw new Error(message); };
        const fail = () => { throw new Error("HTML injection API was called"); };
        Object.defineProperty(Element.prototype, "innerHTML", { set: fail });
        Object.defineProperty(Element.prototype, "outerHTML", { set: fail });
        Object.defineProperty(ShadowRoot.prototype, "innerHTML", { set: fail });
        Element.prototype.insertAdjacentHTML = fail;
        document.write = document.writeln = fail;
        const payload = '<img src=x onerror="window.injected=true"> & "<b>literal</b>';
        const $ = (id) => document.getElementById(id);
        const t = (key) => key + ": " + payload;
        const text = t;
        const MODEL_CHOICES = [
          { provider: "other", keyUrl: "https://example.com/keys", keySite: payload },
          { provider: "deepseek" }, { provider: "custom" }
        ];
        const relativeTime = () => payload;
        const syncBookmarkButton = () => {};
        let bookmarkClicks = 0;
        let noteClicks = 0;
        let translateClicks = 0;
        let settingsClicks = 0;
        const toggleBookmark = () => bookmarkClicks++;
        const openNoteEditor = () => noteClicks++;
        const translatePage = () => translateClicks++;
        const toggleLanguage = () => {};
        const chrome = { runtime: { sendMessage(message, callback) {
          check(message.type === "OPEN_OPTIONS", "Open settings through the background script");
          settingsClicks++;
          callback({ ok: true });
        } } };
        ${popupFunctions}
        ${toolbar}
        ${functionSource(background, "showInlineTranslations")}
        const details = createOriginalDetails(payload, payload);
        check(details.querySelector("summary").textContent === payload, "Summary must preserve literal text");
        check(details.querySelector("p").textContent === payload, "Original must preserve literal text");
        check(!details.querySelector("img,b"), "Original details must not create markup from text");
        renderArticleBody([payload], ["original " + payload]);
        renderComment({ by: payload, time: 1 }, payload, "original " + payload);
        check($("articleContent").querySelector("p").textContent === payload, "Article must preserve translation text");
        check($("comments").querySelector(".comment-content > p").textContent === payload, "Comment must preserve translation text");
        const bookmark = createBookmarkButton({ id: 123 });
        const actions = createDetailActions({ id: 123 });
        document.body.append(bookmark, actions);
        check(actions.querySelectorAll("svg path").length === 2, "Action icons must retain SVG paths");
        check(actions.querySelector("svg").namespaceURI === "http://www.w3.org/2000/svg", "Icons must use the SVG namespace");
        check(actions.querySelector(".bookmark-shape"), "Bookmark styling must be preserved");
        bookmark.click();
        actions.querySelectorAll("button")[0].click();
        actions.querySelectorAll("button")[1].click();
        check(bookmarkClicks === 2 && noteClicks === 1, "Action handlers must still work");
        for (const index of [0, 1, 2, 0]) {
          $("onboardingModel").value = String(index);
          updateOnboardingGuide();
          check($("onboardingGuide").querySelectorAll("a").length === (index === 0 ? 1 : 0), "Provider changes must replace the old guide");
        }
        check($("onboardingGuide").querySelector("a").href === MODEL_CHOICES[0].keyUrl, "Key links must retain the provider URL");
        {
          let choice;
          const selectedModel = () => choice;
          ${functionSource(options, "updateGuide")}
          ${functionSource(options, "updatePrivacyNote")}
          for (choice of [...MODEL_CHOICES, MODEL_CHOICES[0]]) {
            updateGuide();
            check($("keyGuide").querySelectorAll("li").length === (choice.provider === "other" ? 3 : 0), "Options must replace provider instructions");
            check($("keyGuide").textContent.includes(payload), "Options must retain literal localized text");
          }
        }
        addToolbar();
        check(document.querySelectorAll(".hncn-toolbar button").length === 3, "HN toolbar must retain three actions");
        document.querySelector('[data-action="translate"]').click();
        document.querySelector('[data-action="settings"]').click();
        check(translateClicks === 1 && settingsClicks === 1, "HN toolbar handlers must still work");
        check(document.querySelector(".hncn-status").getAttribute("aria-live") === "polite", "Toolbar status must retain accessibility attributes");
        check(showInlineTranslations([{ id: "security-source", translation: payload }], {
          status: payload, hide: payload, show: "show " + payload, remove: payload, mark: payload, lang: "en"
        }).applied === 1, "Inline translation must still be applied");
        check(document.querySelector("[data-hncn-translation-text]").textContent === payload, "Inline translation must preserve literal text");
        const shadow = document.getElementById("hncn-translation-toolbar").shadowRoot;
        check(shadow.querySelector(".status").textContent === payload, "Toolbar labels must stay literal");
        check(!shadow.querySelector("img,b"), "Shadow toolbar must not interpret labels as HTML");
        shadow.getElementById("toggle").click();
        check(document.querySelector("[data-hncn-inline-translation]").style.display === "none", "Toggle must hide translations");
        shadow.getElementById("toggle").click();
        check(document.querySelector("[data-hncn-inline-translation]").style.display === "grid", "Toggle must restore translations");
        shadow.getElementById("remove").click();
        check(!document.getElementById("hncn-translation-toolbar"), "Remove must delete the inline toolbar");
        check(!document.querySelector("img,b") && !window.injected, "No supplied text may become executable markup");
        document.body.dataset.hncnTest = "passed";
      } catch (error) { document.getElementById("result").textContent = error.stack; }
      </script>`);
    const { stdout } = await promisify(execFile)(chrome, [
      "--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-sync", `--user-data-dir=${join(directory, "profile")}`,
      "--virtual-time-budget=3000", "--dump-dom", pathToFileURL(file).href
    ], { timeout: 30000, maxBuffer: 1024 * 1024 });
    assert.ok(stdout.includes('data-hncn-test="passed"'), stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1] || "Browser security checks did not finish");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
