import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const chrome = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser"
].find((path) => path && existsSync(path));
const background = await readFile(new URL("../src/background.js", import.meta.url), "utf8");
// Execute the same self-contained functions Chrome injects into article pages.
const injected = background.slice(background.indexOf("function markTranslatablePageText()"), background.indexOf("function waitForTab("));

for (const width of [1440, 500]) {
  test(`inline translations stay below their source at ${width}px`, { skip: !chrome && "Set CHROME_PATH to run browser layout checks" }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "hncn-layout-"));
    try {
      const file = join(directory, "fixture.html");
      await writeFile(file, `<!doctype html><meta charset="utf-8">
        <style>
          body { margin: 20px; font: 18px/1.5 sans-serif; }
          .grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 16px; }
          .grid > p, .grid > h2 { grid-column: 3 / span 8; width: 100%; max-width: 760px; justify-self: center; }
          .flex { display: flex; gap: 16px; }
          .flex > p { flex: 1; min-width: 0; }
          .flex > aside { flex: 0 0 80px; }
          .normal > p { max-width: 760px; }
          @media (max-width: 600px) { .grid > p, .grid > h2 { grid-column: 1 / -1; } }
        </style>
        <main>
          <section class="grid">
            <h2>Context engineering and prompt engineering</h2>
            <p>After a few years of <strong>prompt engineering</strong>, context engineering has become an important part of building capable agents.</p>
            <p>This second paragraph must stay in the reading column, with its translation immediately below the original text.</p>
          </section>
          <section class="flex">
            <p>A paragraph in a horizontal flex layout should keep its translation inside the same reading area.</p>
            <aside>Sidebar</aside>
          </section>
          <section class="normal">
            <p>Ordinary document flow with an <a href="#example">original link</a> should continue to display the translated text below the paragraph.</p>
            <blockquote>A quoted paragraph should remain readable and preserve the original content when translations are removed.</blockquote>
            <ul><li>A list item should keep its translation inside the item without adding an extra bullet.</li></ul>
          </section>
        </main>
        <pre id="test-result"></pre>
        <script>${injected}
          try {
            const check = (condition, message) => { if (!condition) throw new Error(message); };
            check(innerWidth === ${width}, "Expected viewport width ${width}, got " + innerWidth);
            const labels = { lang: "zh-CN", mark: "译", status: "已翻译", hide: "隐藏", show: "显示", remove: "移除" };
            const translated = "译文应当在原文下方，保持正文宽度，并随窗口尺寸调整。".repeat(5) + "<img src=x onerror=alert(1)>";
            const main = document.querySelector("main");
            const originalHTML = main.innerHTML;
            const originalLink = main.querySelector("a");
            let clicks = 0;
            originalLink.addEventListener("click", (event) => { event.preventDefault(); clicks++; });
            const page = markTranslatablePageText();
            check(page.items.length === 7, "All fixture blocks must be extracted");
            const sources = page.items.map(({ id }) => document.querySelector('[data-hncn-translate-id="' + id + '"]'));
            const originalWidths = sources.map((source) => source.getBoundingClientRect().width);
            const apply = (items) => showInlineTranslations(items.map(({ id }) => ({ id, translation: translated })), labels);
            check(apply(page.items).applied === page.items.length, "All translations must be applied");
            const translations = () => [...document.querySelectorAll("[data-hncn-inline-translation]")];
            translations().forEach((translation, index) => {
              const source = sources[index];
              const range = document.createRange();
              range.selectNodeContents(source);
              if (source.contains(translation)) range.setEndBefore(translation);
              const original = range.getBoundingClientRect();
              const rect = translation.getBoundingClientRect();
              check(rect.top >= original.bottom - 1, "Translation " + index + " must be below the original");
              check(rect.width >= originalWidths[index] * 0.95, "Translation " + index + " must not collapse into a narrow column");
              check(Math.abs(source.getBoundingClientRect().width - originalWidths[index]) < 1, "Source width must remain unchanged");
              check(rect.right <= innerWidth && rect.left >= 0, "Translation must fit the viewport");
              check(translation.querySelector("[data-hncn-translation-text]").textContent === translated, "Translation text must be preserved");
              check(!translation.querySelector("img"), "Translation must not be interpreted as HTML");
              check(translation.lang === "zh-CN" && translation.dir === "auto", "Translation language must be preserved");
              const markRect = translation.querySelector("[data-hncn-translation-mark]").getBoundingClientRect();
              const textNode = translation.querySelector("[data-hncn-translation-text]");
              const firstLineCenter = textNode.getBoundingClientRect().top + parseFloat(getComputedStyle(textNode).lineHeight) / 2;
              check(Math.abs(markRect.top + markRect.height / 2 - firstLineCenter) < 1, "Badge must be centered on the first line, not on the whole paragraph");
              check(translation.scrollWidth <= translation.clientWidth + 1, "Translation must not overflow horizontally");
            });
            const shadow = document.getElementById("hncn-translation-toolbar").shadowRoot;
            shadow.getElementById("toggle").click();
            check(translations().every((node) => getComputedStyle(node).display === "none"), "Hide must hide all translations");
            shadow.getElementById("toggle").click();
            check(translations().every((node) => getComputedStyle(node).display === "grid"), "Show must restore the badge/text grid");
            apply(page.items);
            check(translations().length === page.items.length, "Reapplying must not duplicate translations");
            const again = markTranslatablePageText();
            check(JSON.stringify(again.items.map((item) => item.text)) === JSON.stringify(page.items.map((item) => item.text)), "Retranslation must extract only original text");
            apply(again.items);
            document.getElementById("hncn-translation-toolbar").shadowRoot.getElementById("remove").click();
            check(!document.querySelector("[data-hncn-inline-translation],#hncn-inline-translation-style,#hncn-translation-toolbar"), "Remove must clean up injected elements");
            sources.forEach((source) => source.removeAttribute("data-hncn-translate-id"));
            check(main.innerHTML === originalHTML, "Remove must restore the original markup");
            originalLink.click();
            check(main.querySelector("a") === originalLink && clicks === 1, "Original elements and listeners must survive");
            for (const size of [12, 32]) {
              document.body.style.fontSize = size + "px";
              apply(markTranslatablePageText().items);
              translations().forEach((translation) => {
                const mark = translation.querySelector("[data-hncn-translation-mark]").getBoundingClientRect();
                const text = translation.querySelector("[data-hncn-translation-text]");
                text.textContent = "https://example.com/" + "unbroken".repeat(80);
                const lineCenter = text.getBoundingClientRect().top + parseFloat(getComputedStyle(text).lineHeight) / 2;
                check(Math.abs(mark.top + mark.height / 2 - lineCenter) < 1, "Badge alignment must follow source font size " + size);
                check(translation.scrollWidth <= translation.clientWidth + 1, "Long URLs must wrap at font size " + size);
              });
            }
            // HN first paragraphs are direct text, not <p> elements. Include a
            // long opening post and enough comments to exceed the old limits.
            document.body.innerHTML = '<table id="hnmain"><tbody><tr class="athing"><td><span class="titleline"><a href="#story">Show HN: Yogurt</a></span></td></tr><tr><td class="toptext"></td></tr>' +
              Array.from({ length: 118 }, (_, index) => '<tr><td><div class="commtext">First paragraph ' + index + '<p>Second paragraph</p></div></td></tr>').join("") + '</tbody></table>';
            const post = document.querySelector(".toptext");
            post.textContent = "Long opening post. ".repeat(2000) + "END OF POST";
            document.querySelector(".commtext").textContent = "So true";
            const expected = [...document.querySelectorAll(".titleline > a,.toptext,.commtext")].map((node) => node.innerText.replace(/\\s+/g, " ").trim());
            const hnPage = markTranslatablePageText();
            const groups = new Map();
            hnPage.items.forEach(({ id, text }) => {
              check(Array.from(text).length <= 3000, "Long text must be chunked");
              groups.set(id, (groups.get(id) || "") + text);
            });
            check(JSON.stringify([...groups.values()]) === JSON.stringify(expected), "Every HN title, post and comment must be extracted in full");
            check(hnPage.items.some((item) => item.text === "So true"), "Short comments must not be skipped");
            const hnResult = showInlineTranslations(hnPage.items.map(({ id, text }) => ({ id, translation: text })), labels);
            check(hnResult.applied === 120, "Each HN source must have exactly one translation");
            check(post.nextElementSibling.textContent.includes("END OF POST"), "The end of long posts must be rendered");
            check(document.querySelectorAll("[data-hncn-inline-translation]").length === 120, "Chunk translations must be combined");
            document.body.dataset.hncnTest = "passed";
          } catch (error) {
            document.getElementById("test-result").textContent = error.stack;
          }
        </script>`);
      const { stdout } = await promisify(execFile)(chrome, [
        "--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
        "--disable-background-networking", "--disable-sync", "--force-prefers-reduced-motion",
        `--user-data-dir=${join(directory, "profile")}`, `--window-size=${width},1000`,
        "--dump-dom", pathToFileURL(file).href
      ], { timeout: 30000, maxBuffer: 1024 * 1024 });
      assert.ok(stdout.includes('data-hncn-test="passed"'), stdout.match(/<pre id="test-result">([\s\S]*?)<\/pre>/)?.[1] || "Browser checks did not run");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("HN toolbar translates the whole discussion and retries only unfinished comments", { skip: !chrome }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hncn-content-"));
  try {
    const content = await readFile(new URL("../src/content.js", import.meta.url), "utf8");
    const css = await readFile(new URL("../src/content.css", import.meta.url), "utf8");
    const file = join(directory, "fixture.html");
    await writeFile(file, `<!doctype html><meta charset="utf-8">
      <style>${css}</style>
      <span class="pagetop">Hacker News</span>
      <table><tr class="athing"><td><span class="titleline"><a>Show HN: Yogurt</a></span></td></tr></table>
      <div class="toptext">Opening post<p>Last paragraph</p></div>
      <div class="commtext">So true</div><div class="commtext">Retry this comment</div>
      <pre id="test-result"></pre>
      <script>
        const requests = [];
        let finishTitle;
        let fail = true;
        const longPost = "Long post. ".repeat(600) + "END";
        document.querySelector(".toptext").textContent = longPost;
        window.chrome = { runtime: { sendMessage(message, callback) {
          if (message.type === "GET_PUBLIC_SETTINGS") return callback({ ok: true, settings: { targetLanguage: "zh-CN", autoTranslateTitles: true } });
          requests.push(message.texts);
          if (requests.length === 1) {
            finishTitle = () => callback({ ok: true, translations: ["标题译文"] });
            return;
          }
          if (fail && message.texts.includes("Retry this comment")) { fail = false; return callback({ ok: false, error: "Temporary failure" }); }
          callback({ ok: true, translations: message.texts.map((text) => "译：" + text) });
        } } };
        ${content}
        (async () => {
          const check = (condition, message) => { if (!condition) throw new Error(message); };
          const settle = async () => { for (let index = 0; index < 100; index++) await Promise.resolve(); };
          try {
            await settle();
            check(requests.length === 1, "Automatic translation should still translate only titles");
            const toggle = document.querySelector('[data-action="toggle"]');
            toggle.click();
            finishTitle();
            await settle();
            const title = document.querySelector(".hncn-translation");
            check(title && !title.getClientRects().length, "A title arriving after switching to original must stay hidden");
            toggle.click();
            check(title.getClientRects().length && title.textContent === "标题译文", "Show the translated title");
            const translate = document.querySelector('[data-action="translate"]');
            translate.click();
            await settle();
            check(document.querySelectorAll(".hncn-comment-translation").length === 2, "Post and first comment should survive a later failure");
            check(document.querySelector(".hncn-status").textContent === "Temporary failure", "Failure must be visible");
            check(requests[1].join("") === longPost && requests[1].every((text) => text.length <= 3000), "Long posts must be translated in full using bounded chunks");
            const count = requests.length;
            translate.click();
            await settle();
            check(requests.length === count + 1, "Retry must only request the unfinished comment");
            check(document.querySelectorAll(".hncn-comment-translation").length === 3, "All content must be translated without duplicates");
            const translations = [...document.querySelectorAll(".hncn-translation,.hncn-comment-translation")];
            toggle.click();
            check(translations.every((node) => !node.getClientRects().length), "Toggle must actually hide title, post and comments with content.css loaded");
            check(document.querySelector(".titleline > a").innerText === "Show HN: Yogurt", "The original link stays readable");
            toggle.click();
            check(translations.every((node) => node.getClientRects().length), "Toggle must restore translations");
            document.body.dataset.hncnTest = "passed";
          } catch (error) { document.getElementById("test-result").textContent = error.stack; }
        })();
      </script>`);
    const { stdout } = await promisify(execFile)(chrome, [
      "--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-sync",
      `--user-data-dir=${join(directory, "profile")}`, "--dump-dom", pathToFileURL(file).href
    ], { timeout: 30000, maxBuffer: 1024 * 1024 });
    assert.ok(stdout.includes('data-hncn-test="passed"'), stdout.match(/<pre id="test-result">([\s\S]*?)<\/pre>/)?.[1] || "Browser checks did not run");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
