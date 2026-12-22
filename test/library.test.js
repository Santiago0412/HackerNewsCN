import test from "node:test";
import assert from "node:assert/strict";
import {
  LIBRARY_KEY,
  ReadingLibrary,
  buildLibraryContext,
  exportLibraryJson,
  exportLibraryMarkdown,
  libraryItemFromStory,
  libraryItemToStory
} from "../src/lib/library.js";

class MemoryStorage {
  constructor() { this.data = {}; }
  async get(key) { return key in this.data ? { [key]: structuredClone(this.data[key]) } : {}; }
  async set(values) { Object.assign(this.data, structuredClone(values)); }
  async getBytesInUse(key) { return Buffer.byteLength(JSON.stringify(this.data[key] || null)); }
}

const story = {
  id: 123,
  title: "A useful article",
  url: "https://example.com/article",
  by: "alice",
  score: 42,
  descendants: 7,
  time: 1720000000
};

test("saves, updates, lists and removes local reading records", async () => {
  const storage = new MemoryStorage();
  let now = new Date("2026-07-01T00:00:00.000Z");
  const library = new ReadingLibrary(storage, { now: () => now });
  const input = libraryItemFromStory(story, { translatedTitle: "一篇有用的文章", excerpt: "正文摘录" });
  const saved = await library.save(input);
  assert.equal(saved.savedAt, "2026-07-01T00:00:00.000Z");
  assert.equal(saved.note, "");

  now = new Date("2026-07-02T00:00:00.000Z");
  const updated = await library.update("123", { note: "之后研究这个观点" });
  assert.equal(updated.note, "之后研究这个观点");
  assert.equal(updated.savedAt, saved.savedAt);
  assert.equal(updated.updatedAt, "2026-07-02T00:00:00.000Z");
  assert.equal((await library.list()).length, 1);
  assert.ok(await library.bytesInUse() > 0);

  const removed = await library.remove(123);
  assert.equal(removed.id, "123");
  assert.deepEqual(await library.list(), []);
  assert.deepEqual(storage.data[LIBRARY_KEY].items, {});
});

test("keeps a saved note when article metadata is enriched", async () => {
  const storage = new MemoryStorage();
  const library = new ReadingLibrary(storage, { now: () => new Date("2026-07-01T00:00:00.000Z") });
  await library.save({ ...libraryItemFromStory(story), note: "重要笔记" });
  await library.save({ ...libraryItemFromStory(story, { translatedTitle: "新译名", excerpt: "新摘录" }), note: undefined });
  const item = await library.get(123);
  assert.equal(item.note, "重要笔记");
  assert.equal(item.translatedTitle, "新译名");
  assert.equal(item.excerpt, "新摘录");
});

test("round-trips a saved item to an HN story shape", () => {
  const item = libraryItemFromStory(story, { translatedTitle: "译名" });
  assert.deepEqual(libraryItemToStory(item), {
    id: 123,
    title: story.title,
    url: story.url,
    by: story.by,
    score: story.score,
    descendants: story.descendants,
    time: story.time,
    text: ""
  });
});

test("shared library writes serialize across instances and leave unrelated records untouched", async () => {
  const storage = new MemoryStorage();
  const first = new ReadingLibrary(storage);
  const second = new ReadingLibrary(storage);
  const untouched = { title: "Other", note: " Keep spaces ", extra: 42 };
  await first.save(libraryItemFromStory(story));
  storage.data[LIBRARY_KEY].items[777] = untouched;
  const set = storage.set.bind(storage);
  let release;
  let started;
  const pending = new Promise(resolve => { started = resolve; });
  storage.set = async values => {
    storage.set = set;
    await new Promise(resolve => { release = resolve; started(); });
    await set(values);
  };
  const note = first.update(123, { note: "new note" });
  await pending;
  const another = second.save(libraryItemFromStory({ ...story, id: 456 }));
  await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([note, another]);
  assert.equal((await second.get(123)).note, "new note");
  assert.equal((await first.get(456))?.title, story.title);
  assert.deepEqual(storage.data[LIBRARY_KEY].items[777], untouched);
});

test("storage errors do not block later edits or turn enrichment into a save", async () => {
  const storage = new MemoryStorage();
  const library = new ReadingLibrary(storage);
  await library.save(libraryItemFromStory(story));
  const set = storage.set.bind(storage);
  storage.set = async () => { throw new Error("write failed"); };
  await assert.rejects(library.update(123, { note: "not saved" }), /write failed/);
  storage.set = set;
  assert.equal((await library.update(123, { note: "saved" })).note, "saved");
  await library.remove(123);
  assert.equal(await library.update(123, { excerpt: "late" }, { ifPresent: true }), null);
  assert.equal(await library.get(123), null);
  await assert.rejects(library.update(123, { note: "late" }), /尚未收藏/);
});

test("bounded excerpts keep exact-fit records and omit partial rows in library questions", () => {
  const row = "Revenue | 123456";
  const fit = "X".repeat(12000 - 2 - row.length) + "\n\n" + row;
  assert.equal(libraryItemFromStory(story, { excerpt: fit }).excerpt, fit);
  const clipped = libraryItemFromStory(story, { excerpt: "XX" + fit }).excerpt;
  assert.ok(clipped.length <= 12000 && clipped.endsWith("…") && !clipped.includes("Revenue"), clipped.slice(-20));
  const item = libraryItemFromStory(story, { excerpt: "X".repeat(200) + "\n\n" + row });
  const full = buildLibraryContext([item]);
  assert.ok(full.endsWith(row));
  const limited = buildLibraryContext([item], full.length - 2);
  assert.ok(!limited.includes("Revenue") && limited.endsWith("…") && limited.length <= full.length - 2, limited.slice(-20));
});

test("concurrent ifAbsent saves make one write and preserve a legacy bookmark and backup", async () => {
  const storage = new MemoryStorage();
  let writes = 0;
  const set = storage.set.bind(storage);
  storage.set = async values => { writes++; await set(values); };
  const a = new ReadingLibrary(storage);
  const b = new ReadingLibrary(storage);
  const legacy = { ...libraryItemFromStory(story), note: "original note", excerpt: "old text", extra: "leave intact" };
  storage.data[LIBRARY_KEY] = { version: 1, items: { 123: legacy } };
  const snapshot = structuredClone(storage.data);
  const add = (lib, id) => lib.save(libraryItemFromStory({ ...story, id }), { ifAbsent: true });
  const previous = await Promise.all([add(a, 123), add(b, 123)]);
  assert.equal(writes, 0);
  assert.deepEqual(storage.data, snapshot);
  assert.ok(previous.every(item => item.note === legacy.note && item.excerpt === legacy.excerpt));
  const [first, second] = await Promise.all([add(a, 456), add(b, 456)]);
  assert.equal(writes, 1);
  assert.deepEqual(first, second);
  assert.deepEqual(storage.data[LIBRARY_KEY].items[123], legacy);
  const backup = JSON.parse(exportLibraryJson(await b.list()));
  assert.equal(backup.version, 1);
  assert.equal(backup.items.find(item => item.id === "123").note, "original note");
  assert.deepEqual(backup.items.find(item => item.id === "456"), first);
  assert.match(exportLibraryMarkdown(await b.list()), /original note/);
});

test("a recreated bookmark rejects stale mutations even at the same timestamp and after a backup", async () => {
  const storage = new MemoryStorage();
  const now = () => new Date("2026-01-01T00:00:00.000Z");
  const a = new ReadingLibrary(storage, { now });
  const b = new ReadingLibrary(storage, { now });
  const legacy = { ...libraryItemFromStory(story), savedAt: now().toISOString(), note: "saved", excerpt: "body" };
  storage.data[LIBRARY_KEY] = { version: 1, items: { 123: structuredClone(legacy) } };
  for (let pass = 0; pass < 2; pass++) {
    const old = await a.get(123);
    if (!pass) assert.ok(!("recordId" in old), "Reading a v1 entry must not migrate it");
    const backup = JSON.parse(exportLibraryJson([old]));
    await b.remove(123);
    const replacement = await b.save(backup.items[0]);
    assert.equal(replacement.savedAt, old.savedAt);
    assert.notEqual(replacement.recordId, old.recordId);
    assert.equal(await a.update(123, { excerpt: "stale" }, { ifPresent: true, expected: old }), null);
    await assert.rejects(a.update(123, { note: "stale" }, { expected: old }), { name: "LibraryConflictError" });
    await assert.rejects(a.remove(123, { expected: old }), { name: "LibraryConflictError" });
    assert.deepEqual(await a.get(123), replacement);
  }
});

test("exports readable Markdown and lossless JSON with notes", () => {
  const item = {
    ...libraryItemFromStory(story, { translatedTitle: "一篇有用的文章" }),
    savedAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    note: "我的笔记"
  };
  const exportedAt = new Date("2026-07-03T08:00:00.000Z");
  const markdown = exportLibraryMarkdown([item], exportedAt);
  assert.match(markdown, /# Hacker News 收藏与笔记/);
  assert.match(markdown, /一篇有用的文章/);
  assert.match(markdown, /我的笔记/);
  assert.match(markdown, /https:\/\/example\.com\/article/);
  const json = JSON.parse(exportLibraryJson([item], exportedAt));
  assert.equal(json.format, "hacker-news-cn-library");
  assert.equal(json.items[0].note, "我的笔记");
});

test("builds a bounded model context from titles, notes and excerpts", () => {
  const item = {
    ...libraryItemFromStory(story, { translatedTitle: "一篇有用的文章", excerpt: "很长的正文摘录".repeat(100) }),
    savedAt: "2026-07-01T00:00:00.000Z",
    note: "我的核心想法"
  };
  const context = buildLibraryContext([item], 320);
  assert.ok(context.length <= 320);
  assert.match(context, /一篇有用的文章/);
  assert.match(context, /我的核心想法/);
});

test("prioritizes every saved title and note before long excerpts", () => {
  const first = {
    ...libraryItemFromStory(story, { translatedTitle: "第一篇", excerpt: "第一篇正文".repeat(2000) }),
    savedAt: "2026-07-02T00:00:00.000Z",
    note: "第一条笔记"
  };
  const second = {
    ...libraryItemFromStory({ ...story, id: 124, title: "Second", url: "https://example.org/second" }, { translatedTitle: "第二篇", excerpt: "第二篇正文".repeat(2000) }),
    savedAt: "2026-07-01T00:00:00.000Z",
    note: "第二条笔记"
  };
  const context = buildLibraryContext([first, second], 1000);
  assert.ok(context.length <= 1000);
  assert.match(context, /第一篇/);
  assert.match(context, /第一条笔记/);
  assert.match(context, /第二篇/);
  assert.match(context, /第二条笔记/);
});
