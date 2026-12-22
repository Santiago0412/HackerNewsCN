import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { configureSidebar, restrictStorageAccess } from "../src/lib/browser.js";
import { BROWSERS, createManifest } from "../scripts/extension-manifest.mjs";
import { selectedBrowsers } from "../scripts/build-extension.mjs";

test("Chrome keeps its action-controlled side panel", async () => {
  let behavior;
  await configureSidebar({ sidePanel: { async setPanelBehavior(value) { behavior = value; } } });
  assert.deepEqual(behavior, { openPanelOnActionClick: true });
});

test("Firefox opens its sidebar synchronously inside the toolbar click", async () => {
  let listener;
  let opened = 0;
  await configureSidebar({
    action: { onClicked: { addListener(callback) { listener = callback; } } },
    sidebarAction: { open() { opened++; return Promise.resolve(); } }
  });
  assert.equal(typeof listener, "function");
  listener();
  assert.equal(opened, 1);
});

test("Firefox sidebar rejection is handled without breaking startup", async () => {
  let listener;
  await configureSidebar({
    action: { onClicked: { addListener(callback) { listener = callback; } } },
    sidebarAction: { open: async () => { throw new Error("Window was closed"); } }
  });
  await listener();
});

test("storage access restrictions are applied only when supported", async () => {
  let access;
  await restrictStorageAccess({ storage: { local: { async setAccessLevel(value) { access = value; } } } });
  assert.deepEqual(access, { accessLevel: "TRUSTED_CONTEXTS" });
  await restrictStorageAccess({ storage: { local: {} } });
});

for (const browser of BROWSERS) {
  const namespace = browser === "firefox" ? "browser" : "chrome";
  test(`${browser} background initializes and answers messages using its native API`, () => {
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      const saved = {};
      const listeners = {};
      const api = {
        storage: { local: {
          async get(key) { return key === null ? saved : { [key]: saved[key] }; },
          async set(value) { Object.assign(saved, value); }
        } },
        runtime: {
          async openOptionsPage() { listeners.optionsOpened = true; },
          onInstalled: { addListener(callback) { listeners.install = callback; } },
          onMessage: { addListener(callback) { listeners.message = callback; } }
        },
        ${browser === "chrome" ? `sidePanel: { async setPanelBehavior(value) { listeners.behavior = value; } },` : `
        action: { onClicked: { addListener(callback) { listeners.click = callback; } } },
        sidebarAction: { open() { listeners.opened = true; return Promise.resolve(); } },`}
      };
      globalThis.${namespace} = api;
      await import(${JSON.stringify(new URL("../src/background.js", import.meta.url).href)});
      await listeners.install();
      assert.ok(saved.settings);
      assert.match(saved.installId, /^[0-9a-f-]{36}$/);
      const settings = saved.settings;
      await listeners.install();
      assert.equal(saved.settings, settings);
      const request = (message) => new Promise((resolve) => {
        assert.equal(listeners.message(message, {}, resolve), true);
      });
      const publicSettings = await request({ type: "GET_PUBLIC_SETTINGS" });
      assert.equal(publicSettings.ok, true);
      assert.equal(publicSettings.settings.apiKey, undefined);
      assert.deepEqual(await request({ type: "OPEN_OPTIONS" }), { ok: true });
      assert.equal(listeners.optionsOpened, true);
      api.runtime.openOptionsPage = async () => { throw new Error("Cannot open settings"); };
      assert.deepEqual(await request({ type: "OPEN_OPTIONS" }), { ok: false, error: "Cannot open settings" });
      assert.deepEqual(await request({ type: "TRANSLATE", texts: [] }), { ok: true, translations: [] });
      assert.deepEqual(await request({ type: "CACHE_STATS" }), { ok: true, count: 0 });
      assert.equal((await request({ type: "FETCH_ARTICLE", url: "file:///etc/passwd" })).ok, false);
      const url = "https://example.com/post";
      const other = "https://example.com/other";
      let current = { url };
      let finalUrl = url;
      api.tabs = {
        query: async () => [],
        create: async () => ({ id: 3 }),
        get: async () => ({ ...current, status: "complete" }),
        onUpdated: { addListener() {}, removeListener() {} }
      };
      api.scripting = { executeScript: async () => [{ result: { finalUrl, title: "Article", blocks: ["Content ".repeat(50)] } }] };
      const read = () => request({ type: "RENDER_ARTICLE_INTERACTIVE", url });
      assert.equal((await read()).ok, true);
      current = { url, pendingUrl: other };
      assert.equal((await read()).ok, false);
      current = { url: other };
      assert.equal((await read()).ok, false);
      current = { url };
      finalUrl = other;
      assert.equal((await read()).ok, false);
      ${browser === "chrome" ? `assert.deepEqual(listeners.behavior, { openPanelOnActionClick: true });` : `listeners.click(); assert.equal(listeners.opened, true);`}
    `], { stdio: "pipe" });
  });
}

test("browser manifests share features but use their own background and sidebar", async () => {
  const source = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  const chrome = await createManifest("chrome");
  const firefox = await createManifest("firefox");
  assert.deepEqual(chrome, source);
  assert.equal(chrome.background.service_worker, "src/background.js");
  assert.equal(chrome.sidebar_action, undefined);
  assert.equal(chrome.browser_specific_settings, undefined);
  assert.equal(firefox.minimum_chrome_version, undefined);
  assert.equal(firefox.permissions.includes("sidePanel"), false);
  assert.equal(firefox.side_panel, undefined);
  assert.deepEqual(firefox.background, { scripts: [chrome.background.service_worker], type: "module" });
  assert.equal(firefox.sidebar_action.default_panel, chrome.side_panel.default_path);
  assert.equal(firefox.sidebar_action.open_at_install, false);
  assert.deepEqual(firefox.host_permissions, chrome.host_permissions);
  assert.deepEqual(firefox.optional_host_permissions, chrome.optional_host_permissions);
  assert.deepEqual(firefox.content_scripts, chrome.content_scripts);
  assert.equal(firefox.browser_specific_settings.gecko.strict_min_version, "140.0");
  assert.ok(firefox.browser_specific_settings.gecko.id);
  assert.deepEqual(firefox.browser_specific_settings.gecko.data_collection_permissions.required,
    ["websiteContent", "personalCommunications", "bookmarksInfo", "authenticationInfo"]);
  await assert.rejects(createManifest("unsupported"), /Unsupported browser/);
  assert.deepEqual(selectedBrowsers(), ["chrome", "firefox"]);
  assert.deepEqual(selectedBrowsers("firefox"), ["firefox"]);
  assert.throws(() => selectedBrowsers("unsupported"), /Unsupported browser/);
});
