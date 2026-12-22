import test from "node:test";
import { chrome, runPopupFixture } from "../test-support/popup.mjs";

// Run the real reader UI. Only the network, storage and extension APIs are fakes.
function installReaderMocks(targetLanguage) {
  const stored = window.parent.readerStorage ??= { settings: { setupCompleted: true, targetLanguage } };
  window.libraryModule = () => import("/src/lib/library.js");
  window.secondReader = async () => {
    const frame = window.parent.document.createElement("iframe");
    const loaded = new Promise(resolve => { frame.onload = resolve; });
    frame.src = "/src/popup.html";
    window.parent.document.body.append(frame);
    await loaded;
    return frame.contentWindow;
  };
  const items = {
    1: { id: 1, title: "Ask HN", by: "poster", text: "Opening <b>post</b> &amp; link<p>Second paragraph", kids: [10] },
    10: { id: 10, text: 'First <a href="/item">link</a>.<p>Next line<br>Another line<p>Last' },
    2: { id: 2, title: "Article", url: "https://example.com/post" },
    3: { id: 3, title: "Other", url: "https://example.com/other" }
  };
  window.fetch = async (url) => {
    const id = url.match(/item\/(\d+)\.json/)?.[1];
    return Response.json(id ? items[id] : [1, 2, 3]);
  };
  window.bodyText = "The article is readable before translation finishes. ".repeat(5).trim();
  window.chrome = {
    permissions: { request: async () => true },
    storage: { local: { get: async () => structuredClone(stored), set: async (data) => Object.assign(stored, data) } },
    runtime: {
      async sendMessage({ type, texts, url }) {
        if (type === "TRANSLATE") return { ok: true, translations: texts.map((text) => "译：" + text) };
        if (type === "FETCH_ARTICLE") {
          return { ok: true, html: "<title>Article</title><article><p>" + window.bodyText + "</p></article>", finalUrl: url };
        }
        throw new Error("Unexpected request " + type);
      }
    }
  };
  window.connectBackground = async () => {
    let receive;
    const api = window.chrome.runtime;
    api.onInstalled = { addListener() {} };
    api.onMessage = { addListener(handler) { receive = handler; } };
    await import("/src/background.js");
    api.sendMessage = (message) => new Promise(resolve => receive(message, {}, resolve));
  };
}

async function runReaderTest(run, { language = "zh-CN", args = null } = {}) {
  await runPopupFixture("(" + installReaderMocks + ")(" + JSON.stringify(language) + ")", `<!doctype html><meta charset="utf-8">
    <iframe width="360" height="600"></iframe><pre id="result"></pre>
    <script>
      const check = (ok, message) => { if (!ok) throw new Error(message); };
      const wait = async (condition, label) => {
        for (let i = 0; i < 120; i++) {
          if (condition()) return;
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        throw new Error("Timed out waiting for " + label + " " + frame.contentDocument.getElementById("toast")?.textContent);
      };
      const frame = document.querySelector("iframe");
      frame.onload = async () => {
        try {
          const win = frame.contentWindow;
          const find = selector => win.document.querySelector(selector);
          await wait(() => find(".story-title")?.textContent === "译：Ask HN", "translated feed");
          await (${run})(win, find, check, wait, ${JSON.stringify(args)});
          document.body.dataset.hncnTest = "passed";
        } catch (error) { document.getElementById("result").textContent = error.stack; }
        finally { await fetch("/done", { method: "POST" }); }
      };
      frame.src = "/src/popup.html";
    </script>`);
}

test("discussion keeps the opening text of HN posts and comments in translations and originals", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    find('[data-story-id="1"]').click();
    await wait(() => find(".comment details"), "translated comments");
    const post = "Opening post & link\n\nSecond paragraph";
    const comment = "First link.\n\nNext line\nAnother line\n\nLast";
    check(find("#discussionStory > p").textContent === "译：" + post, "Opening post should start with direct text");
    check(find("#discussionStory details p").textContent === post, "Full original post should be available");
    check(find(".comment-content > p").textContent === "译：" + comment, "Keep the leading link, line breaks and every paragraph");
    check(find(".comment details p").textContent === comment, "Full comment should be available");
  }));

test("an article remains readable while translation is pending and after a model failure", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const api = win.chrome.runtime;
    const send = api.sendMessage;
    let finish;
    api.sendMessage = (message) => message.type === "TRANSLATE"
      ? new Promise((resolve) => { finish = resolve; }) : send(message);
    find('[data-story-id="2"]').click();
    await wait(() => finish, "article translation request");
    const visibleText = () => find("#articleContent > p")?.innerText;
    check(visibleText() === win.bodyText, "Show the original as soon as it is extracted");
    finish({ ok: false, error: "HTTP 429" });
    await wait(() => find("#notice").textContent.includes("429"), "translation error notice");
    check(visibleText() === win.bodyText && !find(".reader-error"), "A failed translation must not discard the article");
    check(find(".article-source").href === "https://example.com/post", "Keep the original link");
    check(find("#translationProgress").hidden && find("#loading").hidden, "Stop progress after an error");
  }));

test("returning to the feed during translation never mixes two articles", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const api = win.chrome.runtime;
    const send = api.sendMessage;
    let finish;
    api.sendMessage = (message) => message.type === "TRANSLATE"
      ? new Promise((resolve) => { finish = resolve; }) : send(message);
    find('[data-story-id="2"]').click();
    await wait(() => finish, "first translation");
    find("#articleBack").click();
    api.sendMessage = send;
    win.bodyText = "This is a different story. ".repeat(10).trim();
    find('[data-story-id="3"]').click();
    await wait(() => find("#articleContent details"), "second article");
    finish({ ok: true, translations: ["Late title", "Late text"] });
    await new Promise(resolve => setTimeout(resolve, 40));
    check(!find("#articleContent").textContent.includes("Late"), "An old response must not be appended to the new article");
    check(win.document.querySelectorAll("#articleContent h1").length === 1, "There must be one header");
    check(find("#articleContent > p").textContent === "译：" + win.bodyText, "Keep the second translation");
    check(find("#articleContent details p").textContent === win.bodyText, "Keep its original");
  }));

test("a hidden app shell falls back to rendered text and excludes the disclosure", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const api = win.chrome.runtime;
    const send = api.sendMessage;
    const calls = [];
    api.sendMessage = async (message) => {
      calls.push(message.type);
      if (message.type === "FETCH_ARTICLE") {
        return { ok: true, finalUrl: message.url, html: "<div hidden><div aria-hidden='true'>" + "Legal disclosure ".repeat(22) + "</div></div>" };
      }
      if (message.type === "RENDER_ARTICLE") {
        return { ok: true, title: "Dynamic", finalUrl: message.url, blocks: [win.bodyText] };
      }
      return send(message);
    };
    find('[data-story-id="2"]').click();
    await wait(() => find("#articleContent details"), "rendered article");
    check(calls.join() === "FETCH_ARTICLE,RENDER_ARTICLE,TRANSLATE", "Do not translate the hidden shell");
    check(find("#articleContent > p").textContent === "译：" + win.bodyText, "Show the dynamic article");
  }));

test("a terminal HTTP error keeps the source link and does not translate or reopen an error page", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const calls = [];
    win.chrome.runtime.sendMessage = async ({ type }) => {
      calls.push(type);
      return { ok: false, error: "HTTP 404", terminal: true };
    };
    find('[data-story-id="2"]').click();
    await wait(() => find(".reader-error"), "article error");
    check(calls.join() === "FETCH_ARTICLE", "Do not reopen a permanent HTTP error");
    check(find(".reader-error").textContent.includes("404"), "Show the HTTP status");
    check(find(".article-source").href === "https://example.com/post", "Allow manual navigation");
  }));

test("plain article text survives charts, tables and a short heading", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check) => {
    const { extractArticleDocument, articleIsReadable } = await import("/src/lib/article.js");
    const url = "https://example.com/report";
    const graph = '<svg aria-label="Sales increased by twenty percent"></svg>';
    const table = "<table><tr><td>Quarter</td><td>Revenue</td></tr></table>";
    for (const figure of [graph, table, graph + table]) {
      const doc = new DOMParser().parseFromString("<article><h2>Report</h2>" + win.bodyText + figure + "</article>", "text/html");
      const result = extractArticleDocument(doc, url);
      const prose = result.blocks.findIndex(text => text.includes(win.bodyText));
      check(prose !== -1 && prose < result.blocks.length - 1, "Direct text should precede the chart or table");
      check(articleIsReadable(result), "The article is readable without paragraph tags");
      if (figure.includes("table")) {
        check(result.blocks.includes("Quarter | Revenue"), "Keep the table as structured content");
        check(!result.blocks[prose].includes("Quarter"), "Do not duplicate table cells in the fallback text");
      }
      if (figure.includes("svg")) check(result.blocks.includes("Sales increased by twenty percent"), "Keep the chart label");
    }
  }));

for (const pending of [true, false]) {
test("late feed translations keep the article context " + (pending ? "during translation" : "after translation"), { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait, pending) => {
    const api = win.chrome.runtime;
    const send = api.sendMessage;
    let finishTitles;
    let finishArticle;
    let question;
    api.sendMessage = (message) => {
      if (message.type === "TRANSLATE" && message.texts[0] === "Ask HN") {
        return new Promise((resolve) => { finishTitles = () => resolve({ ok: true, translations: ["Late", "Article", "Other"] }); });
      }
      if (message.type === "TRANSLATE" && pending) {
        return new Promise(resolve => { finishArticle = () => resolve(send(message)); });
      }
      if (message.type === "ASK") {
        question = message;
        return Promise.resolve({ ok: true, answer: "Answer" });
      }
      return send(message);
    };
    find("#refresh").click();
    await wait(() => finishTitles, "pending feed translation");
    find('[data-story-id="2"]').click();
    if (pending) {
      await wait(() => finishArticle, "article translation pending");
      check(find("#articleContent > p").innerText === win.bodyText, "Original article is visible");
    } else await wait(() => find("#articleContent details"), "article ready");
    find("#chatFab").click();
    const before = find("#chatContextLabel").textContent;
    finishTitles();
    await wait(() => find(".story-title").textContent === "Late", "hidden list update");
    find("#chatQuick button").click();
    await wait(() => question, "assistant request");
    check(question.context.includes(win.bodyText) && !question.context.includes("Ask HN"), "Question must use article text, not the list");
    check(find("#chatContextLabel").textContent === before, "Keep the article context label");
    if (pending) {
      finishArticle();
      await wait(() => find("#articleContent details"), "article translation complete");
      check(find("#chatContextLabel").textContent === before, "Keep the context after translation");
    }
  }, { args: pending }));
}

test("the last clicked article wins in either permission response order", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const send = win.chrome.runtime.sendMessage;
    const fetched = [];
    win.chrome.runtime.sendMessage = (message) => {
      if (message.type === "FETCH_ARTICLE") fetched.push(message.url);
      return send(message);
    };
    for (const order of [[0, 1], [1, 0]]) {
      const grants = [];
      win.chrome.permissions.request = () => new Promise(resolve => grants.push(resolve));
      find('[data-story-id="2"]').click();
      find('[data-story-id="3"]').click();
      check(grants.length === 2, "Both clicks precede any permission response");
      for (const index of order) {
        grants[index](true);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      await wait(() => find("#articleContent details"), "last article");
      check(find(".article-source").href === "https://example.com/other", "Last click wins even if the first grant arrives first");
      check(fetched.splice(0).join() === "https://example.com/other", "Do not fetch an obsolete selection");
      find("#articleBack").click();
    }
  }));

test("an older saved discussion cannot take over a newer article", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    await win.chrome.storage.local.set({ readingLibrary: { items: {
      1: { title: "Saved A", url: "https://news.ycombinator.com/item?id=1" },
      2: { title: "Saved B", url: "https://example.com/post" }
    } } });
    find("#openLibrary").click();
    await wait(() => find(".library-card-title"), "library");
    const card = name => [...win.document.querySelectorAll(".library-card-title")].find(x => x.textContent === name);
    let finish;
    const fetch = win.fetch;
    win.fetch = url => url.endsWith("/item/1.json") ? new Promise(resolve => { finish = () => resolve(fetch(url)); }) : fetch(url);
    card("Saved A").click();
    await wait(() => finish, "saved post lookup");
    card("Saved B").click();
    await wait(() => find("#articleContent details"), "article B");
    finish();
    await new Promise(resolve => setTimeout(resolve, 40));
    check(find("#discussion").hidden && !find("#articleReader").hidden, "Only B should be visible");
    check(find("#articleContent > p").textContent.includes(win.bodyText), "The original selection must not replace B");
    find("#articleBack").click();
    await wait(() => !find("#library").hidden, "return to library");
  }));

test("the article heading takes precedence over the site masthead", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const api = win.chrome.runtime;
    const send = api.sendMessage;
    let requested;
    api.sendMessage = (message) => {
      if (message.type === "FETCH_ARTICLE") return Promise.resolve({
        ok: true, finalUrl: message.url,
        html: "<header><h1>Site name</h1></header><article><h1>Real title</h1><p>" + win.bodyText + "</p></article>"
      });
      if (message.type === "TRANSLATE") requested = message.texts[0];
      return send(message);
    };
    find('[data-story-id="2"]').click();
    await wait(() => find("#articleContent details"), "article with masthead");
    check(requested === "Real title", "The model and cache must receive the article heading");
    check(find("#articleContent h1").textContent === "译：Real title", "Show the translated article title");
  }));

test("English reader retains HTTP status from the actual background error handler", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    await win.connectBackground();
    win.fetch = async () => new win.Response("Not found", { status: 404 });
    find('[data-story-id="2"]').click();
    await wait(() => find(".reader-error"), "404 from background");
    const error = find(".reader-error").textContent;
    check(error.includes("HTTP 404") && !error.includes("Translation failed"), "Unexpected read error: " + error);
  }, { language: "en" }));

test("a single-column layout table keeps direct prose and paragraphs", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check) => {
    const { extractArticleDocument } = await import("/src/lib/article.js");
    for (const content of [win.bodyText, "<p>" + win.bodyText + "</p>"]) {
      const html = "<main><table><tr><td>" + content + "</td></tr><tr><td>Closing words</td></tr></table></main>";
      const result = extractArticleDocument(new DOMParser().parseFromString(html, "text/html"), "https://example.com/table");
      check(result.blocks.join(" ") === win.bodyText + " Closing words", "Keep all text in the single-column layout, in order");
    }
  }));

test("structured tables retain blank fields and repeated rows in order", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check) => {
    const { extractArticleDocument } = await import("/src/lib/article.js");
    const row = "<tr><td>2026</td><td></td><td>7</td></tr>";
    const html = "<table><tr><th>Year</th><th>Note</th><th>Count</th></tr>" + row.repeat(2) +
      "<tr><td></td><td>Last</td><td></td></tr></table>";
    const result = extractArticleDocument(new DOMParser().parseFromString(html, "text/html"), "https://example.com/data");
    const expected = ["Year | Note | Count", "2026 |  | 7", "2026 |  | 7", " | Last | "];
    check(JSON.stringify(result.blocks) === JSON.stringify(expected), "Preserve all column positions and repeated records: " + JSON.stringify(result.blocks));
  }));

test("long paragraphs do not displace bare text around them", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check) => {
    const { extractArticleDocument } = await import("/src/lib/article.js");
    const html = "<article>Lead <em>with</em> a <a>link</a>.<p>" + win.bodyText +
      "</p>Between paragraphs.<p>Short ending.</p>Direct tail.</article>";
    const result = extractArticleDocument(new DOMParser().parseFromString(html, "text/html"), "https://example.com/mixed");
    const expected = "Lead with a link. " + win.bodyText + " Between paragraphs. Short ending. Direct tail.";
    check(result.blocks.join(" ") === expected, "Preserve direct text in document order regardless of paragraph length");
  }));

test("refresh finishing behind bookmarks still translates the returning list", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const fetch = win.fetch;
    let finishRefresh;
    win.fetch = url => url.endsWith("/topstories.json")
      ? new Promise(resolve => { finishRefresh = () => resolve(win.Response.json([3])); }) : fetch(url);
    find("#refresh").click();
    await wait(() => finishRefresh, "feed request started");
    find("#openLibrary").click();
    await wait(() => !find("#library").hidden, "library visible");
    finishRefresh();
    await wait(() => find(".story-title")?.dataset.storyId === "3", "new list rendered");
    check(find("#translationProgress").hidden && find("#loading").hidden, "No list progress over the library");
    find("#libraryBack").click();
    await wait(() => find(".story-title").textContent === "译：Other", "translation of refreshed title");
    check(find(".original-title").innerText === "Other", "The new original should still be visible");
  }));

test("following without topics restores its explanation after visiting bookmarks", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    find('[data-feed="favorites"]').click();
    await wait(() => find("#notice").textContent && !find(".story-title"), "empty following message");
    const message = find("#notice").textContent;
    find("#openLibrary").click();
    await wait(() => !find("#library").hidden, "bookmarks");
    check(!find("#notice").textContent, "The list message does not belong in the library");
    find("#libraryBack").click();
    check(find("#notice").textContent === message, "The empty list must still explain how to select topics");
  }));

test("table-heavy articles preserve the ending and stay within the reader limits", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check) => {
    const { extractArticleDocument } = await import("/src/lib/article.js");
    const extract = html => extractArticleDocument(new DOMParser().parseFromString(html, "text/html"), "https://example.com/long");
    const table = count => "<table>" + "<tr><td>Repeated</td><td>1</td></tr>".repeat(count) + "</table>";
    const ending = "End of report.";
    const report = rows => "<main><p>First paragraph</p>" + table(rows) + "<p>" + win.bodyText + ending + "</p></main>";
    const short = extract(report(151));
    const text = short.blocks.join("\n\n");
    check(text.startsWith("First paragraph") && text.endsWith(ending), "Tables must not displace the narrative");
    check(text.split("Repeated | 1").length === 152 && !short.truncated, "All rows fit when grouped");
    const long = extract(report(3000));
    check(long.truncated && long.blocks.join("").endsWith(ending), "Reserve space for the final prose and flag truncation");
    for (const article of [short, long]) {
      check(article.blocks.length <= 50 && article.blocks.every(x => x.length <= 3000), "Bound each request and section count");
      check(article.blocks.join("").length <= 30000, "The total includes added paragraph breaks");
    }
    const full = "a".repeat(2999) + "😀" + "b".repeat(3100);
    const split = extract("<article><p>" + full + "</p></article>");
    check(split.blocks.join("") === full && split.blocks.every(x => x.isWellFormed()), "Split without breaking Unicode or dropping a long paragraph's tail");
  }));

test("background retries a late article, closes its tab and skips challenge text", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check) => {
    const url = "https://example.com/dynamic";
    let attempts = 0;
    let removed;
    win.chrome.tabs = {
      create: async ({ active }) => { check(!active, "Use an inactive tab"); return { id: 42 }; },
      get: async () => ({ status: "complete" }),
      onUpdated: { addListener() {}, removeListener() {} },
      remove: async id => { removed = id; }
    };
    win.chrome.scripting = { executeScript: async ({ func }) => {
      attempts++;
      const html = attempts === 1 ? "<title>Just a moment...</title>" : "<title>Ready</title>";
      const doc = new DOMParser().parseFromString(html + "<article><p>" + win.bodyText + "</p></article>", "text/html");
      return [{ result: func(doc, url) }];
    } };
    await win.connectBackground();
    const result = await win.chrome.runtime.sendMessage({ type: "RENDER_ARTICLE", url });
    check(result.ok && result.title === "Ready" && attempts === 2, "Wait for the actual article");
    check(removed === 42, "Close the background render tab");
  }));

test("a table row is kept whole or omitted with an explicit reader warning", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const { extractArticleDocument } = await import("/src/lib/article.js");
    const report = tail => "<article><p>" + "A".repeat(200) +
      "</p><table><tr><td>Revenue</td><td>123456</td></tr></table><p>" + "B".repeat(tail) + "</p></article>";
    const extract = tail => extractArticleDocument(new DOMParser().parseFromString(report(tail), "text/html"), "https://example.com/post");
    const exact = extract(29784);
    check(!exact.truncated && exact.blocks[1] === "Revenue | 123456", "An exact-fit row should stay intact");
    const limited = extract(29787);
    check(limited.truncated && !limited.blocks.join("").includes("Revenue"), "Never shorten a number: " + limited.blocks[1].slice(0,20));
    check(limited.blocks.join("") === "A".repeat(200) + "B".repeat(29787), "Keep both surrounding paragraphs");
    const api = win.chrome.runtime;
    const send = api.sendMessage;
    const sent = [];
    let context;
    api.sendMessage = async message => {
      if (message.type === "FETCH_ARTICLE") return { ok: true, finalUrl: message.url, html: report(29787) };
      if (message.type === "TRANSLATE") sent.push(...message.texts);
      if (message.type === "ASK") { context = message.context; return { ok: true, answer: "Answer" }; }
      return send(message);
    };
    find('[data-story-id="2"]').click();
    await wait(() => find("#articleContent details"), "translated clipped article");
    check(find(".article-truncated")?.innerText.includes("部分") && find(".article-truncated").getClientRects().length, "Explain the limit in the reader");
    check(!find("#articleContent").innerText.includes("Revenue") && !sent.join("").includes("Revenue"), "Never show or translate a partial row");
    find("#articleContent [data-bookmark-id]").click();
    await wait(() => find("#libraryBadge").textContent === "1", "saved article");
    const saved = (await win.chrome.storage.local.get()).readingLibrary.items[2];
    check(saved.excerpt.includes("AAAA") && !saved.excerpt.includes("Revenue"), "Do not save the cut figure");
    find("#chatFab").click();
    find("#chatQuick button").click();
    await wait(() => context, "article context");
    check(context.includes("AAAA") && !context.includes("Revenue"), "Do not send the cut figure to chat");
  }));

test("interactive reading never attaches a navigated tab's content to the original bookmark", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const url = "https://example.com/post";
    const other = "https://example.com/other";
    const original = { title: "Saved A", url, excerpt: "Original saved excerpt" };
    await win.chrome.storage.local.set({ readingLibrary: { items: { 2: original } } });
    find("#openLibrary").click();
    await wait(() => find(".library-card-title"), "saved article");
    let attempts = 0;
    win.chrome.tabs = {
      query: async () => [{ id: 82, url }],
      update: async id => ({ id, windowId: 3 }),
      get: async () => ({ status: "complete", url: attempts ? other : url }),
      onUpdated: { addListener() {}, removeListener() {} }
    };
    win.chrome.windows = { update: async () => {} };
    win.chrome.scripting = { executeScript: async () => {
      attempts++;
      const result = attempts === 1 ? { title: "Just a moment", blocks: ["Checking your browser"], finalUrl: url }
        : { title: "Wrong B", blocks: ["Wrong B body ".repeat(30)], finalUrl: other };
      return [{ result }];
    } };
    const api = win.chrome.runtime;
    const mock = api.sendMessage;
    await win.connectBackground();
    const background = api.sendMessage;
    let translated = false;
    api.sendMessage = async message => {
      if (message.type === "FETCH_ARTICLE" || message.type === "RENDER_ARTICLE") return { ok: false, error: "Needs interaction" };
      if (message.type === "RENDER_ARTICLE_INTERACTIVE") return background(message);
      if (message.type === "TRANSLATE") translated = true;
      return mock(message);
    };
    find(".library-card-title").click();
    await wait(() => find(".reader-error") || find("#articleContent details"), "navigation rejection");
    const saved = (await win.chrome.storage.local.get()).readingLibrary.items[2];
    check(!translated && saved.excerpt === original.excerpt, "The wrong article must not reach translation or storage");
    check(find(".reader-error") && find(".article-source").href === url, "Show an error with the original URL");
    check(!find("#articleContent").innerText.includes("Wrong B"), "Only A's information may appear");
  }));

test("background rendering refuses a different document or a pending navigation before saving", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const url = "https://example.com/post";
    const other = "https://example.com/other";
    const saved = { title: "Saved A", url, excerpt: "A only", note: "Keep my note" };
    const storage = win.chrome.storage.local;
    await storage.set({ readingLibrary: { items: { 2: saved } } });
    find("#openLibrary").click();
    await wait(() => find(".library-card-title"), "library");
    let attempts = 0;
    let removed;
    let current = { url };
    win.chrome.tabs = {
      create: async options => { check(!options.active && options.url === url, "Open A in the background"); return { id: 24 }; },
      get: async () => ({ status: "complete", ...current }),
      onUpdated: { addListener() {}, removeListener() {} },
      remove: async id => { removed = id; }
    };
    win.chrome.scripting = { executeScript: async () => {
      if (++attempts === 1) return [{ result: null }];
      current = { url: other };
      return [{ result: { title: "Wrong B", blocks: ["Wrong B ".repeat(40)], finalUrl: other } }];
    } };
    const mock = win.chrome.runtime.sendMessage;
    await win.connectBackground();
    const background = win.chrome.runtime.sendMessage;
    win.fetch = async () => new win.Response("<main>Loading</main>", { headers: { "Content-Type": "text/html" } });
    const calls = [];
    win.chrome.runtime.sendMessage = async message => {
      calls.push(message.type);
      if (message.type === "TRANSLATE") return mock(message);
      if (message.type === "RENDER_ARTICLE_INTERACTIVE") throw new Error("Unexpected interactive fallback");
      return background(message);
    };
    find(".library-card-title").click();
    await wait(() => find(".reader-error") || find("#articleContent details"), "background navigation");
    const item = (await storage.get()).readingLibrary.items[2];
    check(attempts === 2 && removed === 24, "Poll twice and close the temporary tab");
    check(calls.join() === "FETCH_ARTICLE,RENDER_ARTICLE" && item.excerpt === saved.excerpt && item.note === saved.note,
      "Calls " + calls + ", saved excerpt: " + item.excerpt.slice(0, 24));
    check(find(".reader-error") && find(".article-source").href === url && !find("#articleContent").innerText.includes("Wrong B"), "Keep A's source link");
    for (const [documentUrl, tab] of [[other, { url }], [url, { url: other }], [url, { url, pendingUrl: other }]]) {
      current = tab;
      win.chrome.scripting.executeScript = async () => [{ result: { finalUrl: documentUrl, title: "Data", blocks: [win.bodyText] } }];
      const result = await background({ type: "RENDER_ARTICLE", url });
      check(!result.ok && result.terminal, "Check the extracted URL and both current and pending tab URLs");
    }
  }));

test("downstream bookmark and real ASK payload omit a row crossing 12000 characters", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const paragraphs = [2995, 2995, 2995, 2993].map((length, i) => "ABCD"[i].repeat(length));
    const body = paragraphs.join("\n\n") + "\n\n";
    check(body.length === 11986, "Fixture offset");
    const html = "<title>T</title><article><p>" + paragraphs.join("</p><p>") +
      "</p><table><tr><td>Revenue</td><td>123456</td></tr></table></article>";
    await win.connectBackground();
    let context;
    win.fetch = async (url, options) => {
      if (url === "https://example.com/post") return new win.Response(html, { headers: { "Content-Type": "text/html" } });
      const { messages } = JSON.parse(options.body);
      const prompt = messages[0].content;
      let content;
      if (prompt.includes("READING CONTEXT:\n")) {
        context = prompt.split("READING CONTEXT:\n")[1];
        content = "Answer";
      } else content = JSON.stringify(JSON.parse(messages.at(-1).content).map(text => "译：" + text));
      return win.Response.json({ choices: [{ message: { content } }] });
    };
    find('[data-story-id="2"]').click();
    await wait(() => find("#articleContent details"), "translated reader");
    const originals = [...win.document.querySelectorAll("#articleContent details p")].map(node => node.textContent);
    check(originals.join("\n\n") === body + "Revenue | 123456", "The reader must still show the full row");
    find("#articleContent [data-bookmark-id]").click();
    await wait(() => find("#libraryBadge").textContent === "1", "saved article");
    const { excerpt } = (await win.chrome.storage.local.get()).readingLibrary.items[2];
    find("#chatFab").click();
    find("#chatQuick button").click();
    await wait(() => context && find(".chat-msg.ai")?.textContent === "Answer", "provider ASK request and reply");
    check(!excerpt.includes("Revenue") && !context.includes("Revenue"),
      "Saved suffix " + excerpt.slice(-16) + ", ASK suffix " + context.slice(-16));
    for (const value of [excerpt, context]) {
      check(value.length <= 12000 && value.includes(paragraphs.join("\n\n")) && value.endsWith("…"), "Keep the complete paragraphs and mark the omission");
    }
    check(context.startsWith("T\n\n"), "Include the title in the context budget");
    check(find(".article-context-limit")?.innerText.includes("问答") && !find(".article-truncated"), "Explain the shorter context without calling the reader incomplete");
  }));

test("oversized table rows never split numeric cells across reader and translation blocks", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const label = "x".repeat(2994);
    const row = label + " | 123456";
    const html = "<article><p>" + win.bodyText + "</p><table><tr><td>" + label + "</td><td>123456</td></tr></table></article>";
    const send = win.chrome.runtime.sendMessage;
    const sent = [];
    win.chrome.runtime.sendMessage = async message => {
      if (message.type === "FETCH_ARTICLE") return { ok: true, finalUrl: message.url, html };
      if (message.type === "TRANSLATE") sent.push(...message.texts);
      return send(message);
    };
    find('[data-story-id="2"]').click();
    await wait(() => find("#articleContent details"), "translated row");
    const rows = [...win.document.querySelectorAll("#articleContent details p")].map(node => node.textContent);
    check(rows.includes(row) && sent.includes(row), "Unexpected row endings: " + rows.map(text => text.slice(-12)));
    check(sent.every(text => text.length <= 3500) && !find(".article-truncated"), "The complete row fits in one request");
  }));

for (const remove of [false, true]) {
  test("pending article enrichment respects a concurrent " + (remove ? "removal" : "note edit"), { skip: !chrome }, () =>
    runReaderTest(async (win, find, check, wait, remove) => {
      const storage = win.chrome.storage.local;
      const original = { title: "Saved A", url: "https://example.com/post", note: "Old note", excerpt: "Old text" };
      await storage.set({ readingLibrary: { items: { 2: original } } });
      find("#openLibrary").click();
      await wait(() => find(".library-card-title"), "library");
      let finish;
      const send = win.chrome.runtime.sendMessage;
      win.chrome.runtime.sendMessage = message => message.type === "TRANSLATE"
        ? new Promise(resolve => { finish = () => resolve(send(message)); }) : send(message);
      find(".library-card-title").click();
      await wait(() => finish && find("#articleContent > p")?.innerText === win.bodyText, "original before translation");
      // Observe the actual promises, including the no-op update after removal.
      const { ReadingLibrary, LIBRARY_KEY } = await win.libraryModule();
      const operations = {};
      for (const method of ["update", "remove"]) {
        const originalMethod = ReadingLibrary.prototype[method];
        ReadingLibrary.prototype[method] = function (...args) {
          const key = method === "remove" || "note" in args[1] ? "user" : "enrichment";
          operations[key] = originalMethod.apply(this, args);
          return operations[key];
        };
      }
      let commit;
      const write = storage.set;
      const writes = [];
      let submitted = 0;
      let committed;
      const userWrite = new Promise(resolve => { committed = resolve; });
      storage.set = async data => {
        if (!data.readingLibrary) return write(data);
        const first = ++submitted === 1;
        // Hold the user's write. A stale read here must not be committed after it.
        if (first) await new Promise(resolve => { commit = resolve; });
        else await userWrite;
        await write(data);
        writes.push(data.readingLibrary.items[2]?.note ?? "deleted");
        if (first) committed();
      };
      if (remove) {
        win.confirm = () => true;
        find("#articleContent [data-bookmark-id]").click();
      } else {
        find("#articleContent .detail-actions button:last-child").click();
        await wait(() => find("#noteDialog").open, "note editor");
        find("#noteText").value = "New note";
        find("#saveNote").click();
      }
      await wait(() => commit && operations.user, "first write pending");
      finish();
      await wait(() => find("#articleContent details") && operations.enrichment, "translation and enrichment while the write is blocked");
      const locks = await win.navigator.locks.query();
      check(locks.held.some(lock => lock.name === LIBRARY_KEY) && submitted === 1, "The user write must hold the native lock");
      commit();
      const [, enriched] = await Promise.all([operations.user, operations.enrichment]);
      check(remove ? enriched === null && writes.join() === "deleted" : writes.join() === "New note,New note", "Committed writes: " + writes);
      await wait(() => remove ? find("#libraryBadge").hidden : !find("#noteDialog").open, "updated controls");
      const item = (await storage.get()).readingLibrary.items[2];
      check(remove ? !item : item?.note === "New note" && item.excerpt === win.bodyText, "Write order: " + writes);
    }, { args: remove }));
}

test("external discussion never overwrites a saved article excerpt", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    find('[data-story-id="2"]').click();
    await wait(() => find("#articleContent details"), "article");
    find("#articleContent [data-bookmark-id]").click();
    await wait(() => find("#libraryBadge").textContent === "1", "saved");
    find("#articleBack").click();
    find('[data-story-id="2"]').parentElement.querySelector(".discussion-button").click();
    await wait(() => !find("#discussion").hidden && find("#loading").hidden, "discussion");
    const item = (await win.chrome.storage.local.get()).readingLibrary.items[2];
    check(item.excerpt === win.bodyText, "Article was replaced with " + item.excerpt.slice(0, 30));
  }));

test("a stale second reader window cannot erase the first window's note or excerpt", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    // Two independent windows, each with its own popup module and cached savedById.
    const second = await win.secondReader();
    const other = selector => second.document.querySelector(selector);
    const button = '#stories [data-bookmark-id="2"]';
    await wait(() => other(".story-title")?.textContent === "译：Ask HN", "second window initialized");
    check(win !== second && (await win.libraryModule()).ReadingLibrary !== (await second.libraryModule()).ReadingLibrary, "Separate popup instances");
    check([find, other].every(get => get(button).getAttribute("aria-pressed") === "false"), "Both start unsaved");
    find('[data-story-id="2"]').click();
    await wait(() => find("#articleContent details"), "reader A");
    find("#articleContent [data-bookmark-id]").click();
    await wait(() => find("#libraryBadge").textContent === "1", "A saved");
    find("#articleContent .detail-actions button:last-child").click();
    await wait(() => find("#noteDialog").open, "A note editor");
    find("#noteText").value = "A's note";
    find("#saveNote").click();
    await wait(() => !find("#noteDialog").open, "A note committed");
    const stored = async () => (await second.chrome.storage.local.get()).readingLibrary.items[2];
    const before = await stored();
    check(before.note === "A's note" && before.excerpt === win.bodyText, "Shared storage contains A's article and note");
    check(other(button).getAttribute("aria-pressed") === "false", "B still thinks this article is new");
    other(button).click();
    await wait(() => other(button).getAttribute("aria-pressed") === "true", "B bookmark completed");
    const after = await stored();
    check(after.note === before.note && after.excerpt === before.excerpt, "B left note=" + JSON.stringify(after.note) + ", excerpt length=" + after.excerpt.length);
    check(JSON.stringify(after) === JSON.stringify(before), "A duplicate bookmark should leave all fields intact");
    other("#openLibrary").click();
    await wait(() => other(".library-note-preview")?.textContent === before.note, "B shows A's note");

    // Reverse the order: let enrichment own the lock before a second window edits.
    const a = await win.libraryModule();
    const b = await second.libraryModule();
    const firstStore = win.chrome.storage.local;
    const first = new a.ReadingLibrary(firstStore);
    const next = new b.ReadingLibrary(second.chrome.storage.local);
    const set = firstStore.set;
    let release;
    firstStore.set = async data => {
      await new Promise(resolve => { release = resolve; });
      await set(data);
    };
    const enrichment = first.update(2, { excerpt: "New excerpt" }, { ifPresent: true });
    await wait(() => release, "A enrichment pending");
    const note = next.update(2, { note: "B's edit" });
    const locks = await second.navigator.locks.query();
    const held = locks.held.find(lock => lock.name === a.LIBRARY_KEY);
    const pending = locks.pending.find(lock => lock.name === a.LIBRARY_KEY);
    check(held && pending && held.clientId !== pending.clientId, "Different browser clients must queue on the same lock");
    release();
    await Promise.all([enrichment, note]);
    const final = await stored();
    check(final.note === "B's edit" && final.excerpt === "New excerpt", "Keep both committed updates after the queue drains");
  }));

test("rows longer than the translation budget remain whole in the original language", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const label = "X".repeat(3500);
    const row = label + " | 123456";
    const html = "<article><p>" + win.bodyText + "</p><table><tr><td>" + label +
      "</td><td>123456</td></tr></table><p>End</p></article>";
    const mock = win.chrome.runtime.sendMessage;
    const sent = [];
    win.chrome.runtime.sendMessage = async message => {
      if (message.type === "FETCH_ARTICLE") return { ok: true, finalUrl: message.url, html };
      if (message.type === "TRANSLATE") sent.push(...message.texts);
      return mock(message);
    };
    find('[data-story-id="2"]').click();
    await wait(() => find("#articleContent details"), "surrounding translations");
    const visible = [...win.document.querySelectorAll("#articleContent > p")].map(node => node.textContent);
    check(visible.join() === ["译：" + win.bodyText, row, "译：End"].join(), "Keep the long row intact in order");
    check(!sent.some(value => value.includes("XXXX") || value.includes("123")) && sent.includes("End"), "Do not send a partial row or lose the tail");
    check(find(".article-original-rows")?.innerText.includes("原文"), "Explain why this row is untranslated");
  }));

test("a stale window checks the latest note before removal and protects a newer edit from an old form", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const selector = '#stories [data-bookmark-id="2"]';
    find(selector).click();
    await wait(() => find(selector).getAttribute("aria-pressed") === "true", "A saved");
    const second = await win.secondReader();
    const other = selector => second.document.querySelector(selector);
    await wait(() => other(selector)?.getAttribute("aria-pressed") === "true", "B sees the bookmark without a note");
    find("#openLibrary").click();
    const edit = ".library-card-actions button:nth-of-type(2)";
    await wait(() => find(edit), "A library");
    const saveInA = async value => {
      find(edit).click();
      await wait(() => find("#noteDialog").open, "A editor");
      find("#noteText").value = value;
      find("#saveNote").click();
      await wait(() => !find("#noteDialog").open && find(".library-note-preview")?.textContent === value, "A saved note");
    };
    await saveInA("Latest note");
    let confirmed = 0;
    second.confirm = () => { confirmed++; return false; };
    other(selector).click();
    await wait(() => confirmed || other("#libraryBadge").hidden, "delete confirmation");
    const stored = async () => (await win.chrome.storage.local.get()).readingLibrary.items[2];
    check(confirmed === 1 && (await stored())?.note === "Latest note", "Cancel must keep the note added by A");
    other("#openLibrary").click();
    await wait(() => other(edit), "B library");
    other(edit).click();
    await wait(() => other("#noteDialog").open, "B form");
    check(other("#noteText").value === "Latest note", "B starts with the current note");
    other("#noteText").value = "Draft in B";
    await saveInA("Newer edit in A");
    other("#saveNote").click();
    await wait(() => !other("#noteDialog").open || other("#noteError")?.innerText, "stale editor result");
    check((await stored()).note === "Newer edit in A", "The stale editor cannot overwrite a newer note");
    check(other("#noteDialog").open && other("#noteText").value === "Draft in B" && other("#noteError").getClientRects().length, "Keep the draft with a visible warning");
    other("#noteDialog .sheet-close").click();
    other(edit).click();
    await wait(() => other("#noteDialog").open, "reopened editor");
    check(other("#noteText").value === "Newer edit in A" && !other("#noteError").innerText, "Reopen with the latest saved text");
    other("#noteText").value = "";
    other("#saveNote").click();
    await wait(() => !other("#noteDialog").open, "intentional clear");
    check((await stored()).note === "", "An intentional edit can still clear a note");
  }));

for (const change of ["first save", "new excerpt", "delete and recreate"]) {
  test("late translation cannot replace another window's " + change, { skip: !chrome }, () =>
    runReaderTest(async (win, find, check, wait, change) => {
      const button = '#stories [data-bookmark-id="2"]';
      const link = '[data-story-id="2"]';
      const saved = () => find(button).getAttribute("aria-pressed") === "true";
      if (change !== "first save") {
        find(button).click();
        await wait(saved, "initial bookmark");
      }
      const second = await win.secondReader();
      const other = selector => second.document.querySelector(selector);
      await wait(() => other(".story-title")?.textContent === "译：Ask HN", "B ready");
      second.bodyText = "Older article in B. ".repeat(20).trim();
      const mock = second.chrome.runtime.sendMessage;
      let finish;
      second.chrome.runtime.sendMessage = message => message.type === "TRANSLATE"
        ? new Promise(resolve => { finish = () => resolve({ ok: true, translations: ["Old B title", "Old B text"] }); }) : mock(message);
      other(link).click();
      await wait(() => finish && other("#articleContent > p")?.innerText === second.bodyText, "B has extracted the original");
      if (change === "delete and recreate") {
        find(button).click();
        await wait(() => !saved(), "delete first generation");
      }
      win.bodyText = "Updated article in A. ".repeat(20).trim();
      find(link).click();
      await wait(() => find("#articleContent details"), "A has translated the newer article");
      if (!saved()) find("#articleContent [data-bookmark-id]").click();
      await wait(saved, "A saved newer article");
      find("#articleContent .detail-actions button:last-child").click();
      await wait(() => find("#noteDialog").open, "A note");
      find("#noteText").value = "Keep A's note";
      find("#saveNote").click();
      await wait(() => !find("#noteDialog").open, "note committed");
      const read = async () => (await win.chrome.storage.local.get()).readingLibrary.items[2];
      const before = await read();
      check(before.excerpt === win.bodyText && before.note === "Keep A's note", "Start with A's newer record");
      if (change === "first save") {
        other("#articleContent [data-bookmark-id]").click();
        await wait(() => other(button).getAttribute("aria-pressed") === "true", "B refreshed a duplicate bookmark");
        check(JSON.stringify(await read()) === JSON.stringify(before), "B's ifAbsent save must not modify A");
      }
      finish();
      await wait(() => other("#articleContent h1")?.textContent === "Old B title", "B translation displayed");
      await second.navigator.locks.request("readingLibrary", () => {});
      const after = await read();
      check(JSON.stringify(before) === JSON.stringify(after), "Late write: " + after.translatedTitle + ", " + after.excerpt.slice(0, 20) + ", " + after.note);
    }, { args: change }));
}

test("typing during a pending note save keeps the newer draft editable", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    find('#stories [data-bookmark-id="2"]').click();
    await wait(() => find("#libraryBadge").textContent === "1", "bookmarked");
    find("#openLibrary").click();
    await wait(() => find(".library-card-actions button:nth-of-type(2)"), "library");
    find(".library-card-actions button:nth-of-type(2)").click();
    await wait(() => find("#noteDialog").open, "editor");
    const storage = win.chrome.storage.local;
    const set = storage.set;
    let release;
    storage.set = async data => {
      storage.set = set;
      await new Promise(resolve => { release = resolve; });
      await set(data);
    };
    const type = value => {
      const input = find("#noteText");
      check(!input.readOnly && !input.disabled, "Keep the editor usable");
      input.value = value;
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    };
    type("First draft");
    find("#saveNote").click();
    await wait(() => release, "storage write pending");
    type("First draft plus new text");
    release();
    await wait(() => !find("#noteDialog").open || find(".library-note-preview").textContent === "First draft", "first commit");
    const note = async () => (await storage.get()).readingLibrary.items[2].note;
    check(find("#noteDialog").open && find("#noteText").value === "First draft plus new text", "Editor closed on a newer draft, stored " + await note());
    check(await note() === "First draft" && !find("#saveNote").disabled, "Keep the first commit and enable a second save");
    find("#saveNote").click();
    await wait(() => !find("#noteDialog").open, "newer draft committed");
    check(await note() === "First draft plus new text", "The second save must use the refreshed record");
  }));

test("first Ask HN bookmark includes comments that finish loading after the click", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const fetch = win.fetch;
    let finish;
    win.fetch = url => url.endsWith("/item/10.json") ? new Promise(resolve => { finish = () => resolve(fetch(url)); }) : fetch(url);
    find('[data-story-id="1"]').click();
    await wait(() => finish && find('#discussionStory [data-bookmark-id="1"]'), "comment pending");
    find('#discussionStory [data-bookmark-id="1"]').click();
    await wait(() => find("#libraryBadge").textContent === "1", "first bookmark");
    const excerpt = async () => (await win.chrome.storage.local.get()).readingLibrary.items[1].excerpt;
    check(!(await excerpt()).includes("Last"), "The comment has not arrived");
    finish();
    await wait(() => find(".comment details"), "translated discussion");
    await win.navigator.locks.request("readingLibrary", () => {});
    const saved = await excerpt();
    check(saved.includes("Second paragraph") && saved.includes("Last"), "Missing late comment: " + saved.slice(-80));
  }));

test("writing a first note directly on a URL-less Ask HN keeps its translated title and discussion", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    find('[data-story-id="1"]').click();
    await wait(() => find(".comment details"), "Ask HN discussion");
    find("#discussionStory .detail-actions button:last-child").click();
    await wait(() => find("#noteDialog").open, "automatic bookmark via note editor");
    find("#noteText").value = "My note";
    find("#saveNote").click();
    await wait(() => !find("#noteDialog").open, "note committed");
    const item = (await win.chrome.storage.local.get()).readingLibrary.items[1];
    check(item.note === "My note" && item.url === "https://news.ycombinator.com/item?id=1", "Keep the discussion link and note");
    check(item.translatedTitle === "译：Ask HN" && item.author === "poster" && item.excerpt.includes("Second paragraph") && item.excerpt.includes("Last"),
      "Stored title=" + JSON.stringify(item.translatedTitle) + ", author=" + JSON.stringify(item.author) + ", excerpt length=" + item.excerpt.length);
  }));

test("a failed library refresh after a committed note shows a visible save confirmation and warning", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    find('#stories [data-bookmark-id="2"]').click();
    await wait(() => find("#libraryBadge").textContent === "1", "bookmark");
    find("#openLibrary").click();
    await wait(() => find(".library-card-actions button:nth-of-type(2)"), "library");
    find(".library-card-actions button:nth-of-type(2)").click();
    await wait(() => find("#noteDialog").open, "editor");
    const storage = win.chrome.storage.local;
    const get = storage.get;
    const set = storage.set;
    let writes = 0;
    let failed = false;
    let unhandled = false;
    win.addEventListener("unhandledrejection", event => { unhandled = true; event.preventDefault(); });
    storage.set = async data => { await set(data); if (data.readingLibrary) writes++; };
    storage.get = async key => {
      if (!failed && writes === 1 && key === "readingLibrary") {
        failed = true;
        throw new Error("readback failed");
      }
      return get(key);
    };
    find("#noteText").value = "Committed once";
    find("#saveNote").click();
    await wait(() => failed && !find("#noteDialog").open, "post-save read failure");
    check(writes === 1 && (await get()).readingLibrary.items[2].note === "Committed once", "The note was already committed");
    const toast = find("#toast");
    check(!unhandled && toast.getClientRects().length && toast.innerText.includes("已保存") && toast.innerText.includes("刷新"),
      "The warning must be outside the closed dialog: " + toast.innerText + ", unhandled=" + unhandled);
  }));

test("table line breaks separate numbers in static and rendered articles without splitting inline digits", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const html = "<article><p>" + win.bodyText + "</p><table><tr><td>Readings</td><td>12<br>34</td>" +
      "<td><div>56</div><div>78</div></td><td>1<em>2</em>3</td></tr></table></article>";
    const expected = "Readings | 12 34 | 56 78 | 123";
    const url = "https://example.com/post";
    const mock = win.chrome.runtime.sendMessage;
    const sent = [];
    win.chrome.runtime.sendMessage = async message => {
      if (message.type === "FETCH_ARTICLE") return { ok: true, finalUrl: url, html };
      if (message.type === "TRANSLATE") sent.push(...message.texts);
      return mock(message);
    };
    find('[data-story-id="2"]').click();
    await wait(() => find("#articleContent details"), "static extraction");
    const row = blocks => blocks?.find(text => text.startsWith("Readings")) || "(omitted)";
    const original = row([...win.document.querySelectorAll("#articleContent details p")].map(el => el.textContent));
    find("#articleContent [data-bookmark-id]").click();
    await wait(() => find("#libraryBadge").textContent === "1", "saved table");
    const saved = (await win.chrome.storage.local.get()).readingLibrary.items[2].excerpt;
    // Mount the same table so the injected reader can see real layout and innerText.
    const doc = new win.DOMParser().parseFromString(html, "text/html");
    win.document.body.append(doc.querySelector("article"));
    win.chrome.tabs = {
      create: async () => ({ id: 42 }), get: async () => ({ status: "complete", url }),
      onUpdated: { addListener() {}, removeListener() {} }, remove: async () => {}
    };
    win.chrome.scripting = { executeScript: async ({ func }) => [{ result: func(win.document, url) }] };
    await win.connectBackground();
    const rendered = await win.chrome.runtime.sendMessage({ type: "RENDER_ARTICLE", url });
    check(rendered.ok && original === expected && row(rendered.blocks) === expected,
      "Static: " + original + ", rendered: " + row(rendered.blocks));
    check(row(sent) === expected && saved.includes(expected), "The translator and saved excerpt must keep the same values");
    check(win.document.querySelector("article table br"), "Do not edit the source DOM");
  }));

test("a saved Ask HN still translates when its excerpt update fails", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    find('#stories [data-bookmark-id="1"]').click();
    await wait(() => find("#libraryBadge").textContent === "1", "saved Ask HN");
    const storage = win.chrome.storage.local;
    const before = (await storage.get()).readingLibrary.items[1];
    const set = storage.set;
    const mock = win.chrome.runtime.sendMessage;
    let writes = 0;
    let translations = 0;
    storage.set = async data => {
      if (data.readingLibrary) { writes++; throw new Error("excerpt write rejected"); }
      return set(data);
    };
    win.chrome.runtime.sendMessage = async message => {
      if (message.type === "TRANSLATE") translations++;
      return mock(message);
    };
    find('[data-story-id="1"]').click();
    await wait(() => writes && find("#loading").hidden && (find(".comment details") || find("#notice").textContent), "failed enrichment");
    const notice = find("#notice").innerText;
    check(translations === 1 && find(".comment details") && find("#discussionStory details"),
      "Translation requests=" + translations + ", notice=" + notice);
    check(writes === 1 && JSON.stringify(before) === JSON.stringify((await storage.get()).readingLibrary.items[1]), "Preserve the previous record");
    check(find(".comment-content > p").innerText.includes("译：") && find(".comment details p").textContent.includes("Last"), "Keep translation and original");
    check(notice.includes("收藏") && !notice.includes("讨论加载失败"), "Report only the failed bookmark operation: " + notice);
  }));

test("a delayed note opener cannot replace an unsaved draft for a different story", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    find('#stories [data-bookmark-id="3"]').click();
    await wait(() => find("#libraryBadge").textContent === "1", "B bookmarked");
    const peer = await win.secondReader();
    let release;
    const holding = peer.navigator.locks.request("readingLibrary", () => new Promise(resolve => { release = resolve; }));
    await wait(() => release, "another window holds the real lock");
    find('[data-story-id="2"]').click();
    await wait(() => find("#articleContent details"), "A translated");
    find("#articleContent .detail-actions button:last-child").click();
    const state = await win.navigator.locks.query();
    check(state.pending.some(lock => lock.name === "readingLibrary"), "The automatic bookmark for A must actually be queued");
    check(!find("#noteDialog").open, "A must wait for the bookmark");
    find("#articleBack").click();
    find('[data-story-id="3"]').click();
    await wait(() => find("#articleContent details") && find('.article-source').href.endsWith("/other"), "B translated");
    find("#articleContent .detail-actions button:last-child").click();
    await wait(() => find("#noteDialog").open, "B editor");
    const title = find("#noteTitle").textContent;
    find("#noteText").value = "Unsaved B draft";
    find("#noteText").dispatchEvent(new win.Event("input", { bubbles: true }));
    release();
    await holding;
    await win.navigator.locks.request("readingLibrary", () => {});
    await wait(() => find("#libraryBadge").textContent === "2", "A automatic bookmark committed");
    check(find("#noteDialog").open && find("#noteTitle").textContent === title && find("#noteText").value === "Unsaved B draft",
      "Late A opener replaced B: title=" + find("#noteTitle").textContent + ", draft=" + JSON.stringify(find("#noteText").value));
    find("#saveNote").click();
    await wait(() => !find("#noteDialog").open, "B saved");
    const { items } = (await win.chrome.storage.local.get()).readingLibrary;
    check(items[3].note === "Unsaved B draft" && items[2].note === "", "The draft belongs to B only");
  }));

for (const rendered of [false, true]) {
  for (const external of [false, true]) {
    test("CSS visibility in provider input: " + (rendered ? "rendered" : "static") + (external ? " external" : " embedded"), { skip: !chrome }, () =>
      runReaderTest(async (win, find, check, wait, { rendered, external }) => {
        const url = "https://example.com/post";
        const css = ".absent { display: none } .invisible { visibility: hidden } .visible-test { display: block }";
        const rules = external ? '<link rel="stylesheet" href="/unknown.css">' : "<style>" + css + "</style>";
        const html = "<title>Report</title>" + rules + "<article><p>" + win.bodyText + "</p>" +
          '<div class="absent">PRIVATE_BARE</div><div class="invisible">PRIVATE_QUIET</div>' +
          '<div hidden>PRIVATE_HIDDEN</div><div style="display:none">PRIVATE_INLINE</div>' +
          '<div class="visible-test">VISIBLE_BARE</div><p class="absent">PRIVATE_PARAGRAPH hidden by CSS</p>' +
          '<p>VISIBLE_PARAGRAPH normal text.</p><p>Keep <span class="invisible">PRIVATE_SPAN</span>this sentence intact.</p>' +
          '<table><tr><td>VISIBLE_CELL</td><td class="invisible">PRIVATE_CELL</td><td>123456</td></tr></table></article>';
        if (rendered) {
          const source = new win.DOMParser().parseFromString(html, "text/html");
          // Apply the site's CSS only in the rendered case, without fetching an external resource.
          const style = win.document.createElement("style");
          style.textContent = css;
          win.document.head.append(style);
          win.document.body.append(source.querySelector("article"));
          check(!find("article .absent").getClientRects().length && win.getComputedStyle(find("article td.invisible")).visibility === "hidden", "Actual stylesheet hides the controls");
          check(find("article .visible-test").getClientRects().length, "Visible control has layout");
        }
        win.chrome.tabs = {
          create: async () => ({ id: 56 }), get: async () => ({ status: "complete", url }),
          onUpdated: { addListener() {}, removeListener() {} }, remove: async () => {}
        };
        win.chrome.scripting = { executeScript: async ({ func }) => {
          if (!rendered) throw new Error("No live DOM available in static fixture");
          return [{ result: func(win.document, url) }];
        } };
        const sent = [];
        await win.connectBackground();
        win.fetch = async (target, options) => {
          if (target === url) return new win.Response(rendered ? "<main>Loading</main>" : html, { headers: { "Content-Type": "text/html" } });
          const request = JSON.parse(options.body);
          const texts = JSON.parse(request.messages.at(-1).content);
          sent.push(...texts);
          return win.Response.json({ choices: [{ message: { content: JSON.stringify(texts.map(text => "译：" + text)) } }] });
        };
        find('[data-story-id="2"]').click();
        await wait(() => find("#articleContent details") || find(".reader-error"), "provider response");
        const originals = [...win.document.querySelectorAll("#articleContent details p")].map(node => node.textContent).join("\n");
        const input = sent.join("\n");
        const markers = text => text.match(/(?:PRIVATE|VISIBLE)_[A-Z]+/g)?.sort().join();
        const diagnostic = "Provider=" + markers(input) + " reader=" + markers(originals);
        check(input.includes(win.bodyText) && input.includes("VISIBLE_PARAGRAPH") && input.includes("VISIBLE_CELL |  | 123456"), diagnostic);
        check(!input.includes("PRIVATE_") && !originals.includes("PRIVATE_") && markers(input) === markers(originals), diagnostic);
        if (external && !rendered) {
          check(!input.includes("VISIBLE_BARE") && find(".article-truncated")?.getClientRects().length, "Flag withheld unstructured text when CSS is unavailable");
        } else check(input.includes("VISIBLE_BARE") && input.includes("Keep this sentence intact."), "Keep known visible text");
        if (rendered) check(find("article td.invisible").textContent === "PRIVATE_CELL", "Never change the live page");
      }, { args: { rendered, external } }));
  }
}

test("unresolved styles do not trim a numeric span or discard a visible styled paragraph when rendering is available", { skip: !chrome }, () =>
  runReaderTest(async (win, find, check, wait) => {
    const html = '<link rel="stylesheet" href="/unknown.css"><article><p>' + win.bodyText +
      '</p><p class="lead">Visible lead after styles load.</p><table><tr><td>Sum</td><td>12<span class="decimal">34</span></td></tr></table></article>';
    const url = "https://example.com/post";
    const { extractArticleDocument } = await import("/src/lib/article.js");
    const doc = new DOMParser().parseFromString(html, "text/html");
    const partial = extractArticleDocument(doc, url);
    const send = win.chrome.runtime.sendMessage;
    const sent = [];
    let renders = 0;
    win.chrome.runtime.sendMessage = async message => {
      if (message.type === "FETCH_ARTICLE") return { ok: true, finalUrl: url, html };
      if (message.type === "RENDER_ARTICLE") {
        renders++;
        win.document.body.append(doc.querySelector("article"));
        return { ok: true, ...extractArticleDocument(win.document, url) };
      }
      if (message.type === "TRANSLATE") sent.push(...message.texts);
      return send(message);
    };
    find('[data-story-id="2"]').click();
    await wait(() => find("#articleContent details"), "style verification");
    check(!partial.blocks.includes("Sum | 12") && !sent.includes("Sum | 12"), "Do not turn a styled 1234 into 12");
    check(renders === 1 && sent.includes("Sum | 1234") && sent.includes("Visible lead after styles load."), "Keep verified semantic content");
  }));

for (const scenario of [
  { name: "external hidden ancestor", external: true },
  { name: "external hidden ancestor without a render result", external: true, failRender: true },
  { name: "print-only hiding", css: "@media print { .decimal { display:none } }", staticOnly: true },
  { name: "later visible rule", css: ".decimal { display:none } .decimal { display:inline }", staticOnly: true },
  { name: "more specific visible rule", css: ".decimal { display:none } td .decimal { display:inline }" },
  { name: "conflicting selectors without a render result", css: ".decimal { display:none } td .decimal { display:inline }", failRender: true },
  { name: "important hiding survives a later rule", css: ".decimal { display:none !important } .decimal { display:inline }", hidden: true }
]) {
  test("CSS screen comparison: " + scenario.name, { skip: !chrome }, () =>
    runReaderTest(async (win, find, check, wait, { external, failRender, css, hidden, staticOnly }) => {
      const url = "https://example.com/post";
      const href = external && win.URL.createObjectURL(new win.Blob([".secret{display:none}"], { type: "text/css" }));
      const styles = external ? '<link rel="stylesheet" href="' + href + '">' : "<style>" + css + "</style>";
      const wrapped = external ? '<div class="secret"><p>PRIVATE_WRAPPED hidden paragraph.</p></div>' : "";
      const value = external ? "1234" : '12<span class="decimal">34</span>';
      const html = "<title>Report</title>" + styles + "<article><p>" + win.bodyText + "</p>" + wrapped +
        "<p>Visible paragraph.</p><table><tr><td>Sum</td><td>" + value + "</td></tr></table></article>";
      // Have Chrome load the stylesheet and resolve the cascade independently of the static reader.
      const frame = win.document.createElement("iframe");
      const loaded = new Promise(resolve => { frame.onload = resolve; });
      frame.srcdoc = html;
      win.document.body.append(frame);
      await loaded;
      if (external) win.URL.revokeObjectURL(href);
      const live = frame.contentDocument;
      const screen = live.querySelector("article").innerText;
      const row = "Sum | " + live.querySelector("td:last-child").innerText;
      check(screen.includes("Visible paragraph.") && !screen.includes("PRIVATE_WRAPPED"), "Screen paragraph visibility");
      check(row === (hidden ? "Sum | 12" : "Sum | 1234"), "Actual screen value: " + row);
      const { extractArticleDocument } = await import("/src/lib/article.js");
      const partial = extractArticleDocument(new win.DOMParser().parseFromString(html, "text/html"), url);
      const rendered = extractArticleDocument(live, url);
      let renders = 0;
      win.chrome.tabs = {
        create: async () => ({ id: 56 }), get: async () => ({ status: "complete", url }),
        onUpdated: { addListener() {}, removeListener() {} }, remove: async () => {}
      };
      win.chrome.scripting = { executeScript: async ({ func }) => {
        renders++;
        if (failRender) throw new Error("No live DOM available");
        return [{ result: func(live, url) }];
      } };
      const sent = [];
      let context;
      await win.connectBackground();
      win.fetch = async (target, options) => {
        if (target === url) return new win.Response(html, { headers: { "Content-Type": "text/html" } });
        const { messages } = JSON.parse(options.body);
        let content;
        if (messages[0].content.includes("READING CONTEXT:\n")) {
          context = messages[0].content.split("READING CONTEXT:\n")[1];
          content = "Answer";
        } else {
          const texts = JSON.parse(messages.at(-1).content);
          sent.push(...texts);
          content = JSON.stringify(texts.map(text => "译：" + text));
        }
        return win.Response.json({ choices: [{ message: { content } }] });
      };
      find('[data-story-id="2"]').click();
      await wait(() => find("#articleContent details"), "translated article");
      const originals = [...win.document.querySelectorAll("#articleContent details p")].map(p => p.textContent);
      find("#articleContent [data-bookmark-id]").click();
      await wait(() => find("#libraryBadge").textContent === "1", "bookmark");
      const saved = (await win.chrome.storage.local.get()).readingLibrary.items[2].excerpt;
      find("#chatFab").click();
      find("#chatQuick button").click();
      await wait(() => context && find(".chat-msg.ai")?.textContent === "Answer", "ASK response");
      const outputs = { rendered: rendered.blocks.join("\n"), reader: originals.join("\n"), provider: sent.join("\n"), saved, context };
      const warning = !!find(".article-truncated")?.getClientRects().length;
      const fallback = partial.blocks.join("\n");
      const describe = text => [text.match(/Sum \| *\d*/)?.[0], text.includes("PRIVATE_WRAPPED")];
      const diagnostic = JSON.stringify({ screen: row, static: describe(fallback), renders, warning,
        ...Object.fromEntries(Object.entries(outputs).map(([key, text]) => [key, describe(text)])) });
      for (const [key, value] of Object.entries(outputs)) {
        check(value.includes(win.bodyText) && value.includes("Visible paragraph.") && !value.includes("PRIVATE_WRAPPED"), diagnostic);
        if (failRender && !external && key !== "rendered") {
          check(value.includes("Sum |") && !/\d/.test(value), diagnostic);
        } else check(value.match(/Sum \| *\d*/)?.[0] === row, diagnostic);
      }
      check(!fallback.includes("PRIVATE_WRAPPED") && (partial.blocks.includes(row)
        || (partial.truncated && partial.needsStyleCheck && !/Sum \| *\d/.test(fallback))), diagnostic);
      if (external || failRender) check(renders === 1 && partial.needsStyleCheck && partial.truncated, diagnostic);
      if (staticOnly) check(renders === 0 && partial.blocks.includes(row) && !partial.truncated, diagnostic);
      check(warning === !!failRender, diagnostic);
    }, { args: scenario }));
}
