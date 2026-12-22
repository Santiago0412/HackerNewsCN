import { articleIsReadable, extractArticleDocument, limitReadingText, READING_TEXT_LIMIT } from "./lib/article.js";
import { extensionApi as chrome } from "./lib/browser.js";
import {
  LANGUAGE_CHOICES,
  MODEL_CHOICES,
  customEndpointPermission,
  hasModelAccess,
  normalizeSettings,
  resolveTargetLanguage,
  selectedModelIndex,
  validateConfiguration
} from "./lib/settings.js";
import { applyDocumentTranslations, createTranslator } from "./lib/ui-i18n.js";
import {
  LibraryConflictError,
  ReadingLibrary,
  buildLibraryContext,
  exportLibraryJson,
  exportLibraryMarkdown,
  libraryItemFromStory,
  libraryItemToStory,
  sameLibraryRecord
} from "./lib/library.js";

const API = "https://hacker-news.firebaseio.com/v0";
const PAGE_SIZE = 20;
const COMMENT_LIMIT = 10;
const TRANSLATION_CONCURRENCY = 3;
const TRANSLATION_BATCH_LIMIT = 3500;
const ARTICLE_QUICK_KEYS = ["quickArticleSummary", "quickArticleTerms", "quickArticleMeaning"];
const DISCUSSION_QUICK_KEYS = ["quickDiscussionSummary", "quickDiscussionDifferences", "quickDiscussionBest"];
const LIST_QUICK_KEYS = ["quickListWorthReading", "quickListTopics", "quickListRecommend"];
const LIBRARY_QUICK_KEYS = ["quickLibrarySummary", "quickLibraryTopics", "quickLibraryResearch"];
const DEFAULT_UI_SCALE = 1.1;
const MIN_UI_SCALE = 0.9;
const MAX_UI_SCALE = 1.5;
const TOPIC_KEYS = { ai: "topicAI", programming: "topicProgramming", startup: "topicStartup", security: "topicSecurity", science: "topicScience", hardware: "topicHardware", design: "topicDesign", culture: "topicCulture" };
const TOPICS = {
  ai: ["ai", "llm", "gpt", "model", "machine learning", "neural", "agent", "openai", "anthropic"],
  programming: ["programming", "developer", "code", "compiler", "javascript", "python", "rust", "golang", "database", "api"],
  startup: ["startup", "founder", "funding", "venture", "business", "launch", "acquisition", "revenue"],
  security: ["security", "privacy", "vulnerability", "malware", "breach", "encryption", "attack", "cve"],
  science: ["science", "research", "physics", "biology", "space", "climate", "mathematics", "quantum"],
  hardware: ["hardware", "chip", "cpu", "gpu", "semiconductor", "raspberry pi", "robot", "device"],
  design: ["design", "ui", "ux", "typography", "css", "visual", "interface"],
  culture: ["history", "book", "music", "culture", "society", "education", "language"]
};

let settings = {};
let t = createTranslator("en");
let activeFeed = "topstories";
let stories = [];
let feedRun = 0;
let feedNotice = { text: "", type: "" };
let fetchingFeed = false;
let progressRun = 0;
let uiScale = DEFAULT_UI_SCALE;
let currentPageLabelTimer;
let activeScreen = "list";
let detailRun = 0;
let detailReturnScreen = "list";
let libraryItems = [];
let savedById = new Map();
let noteTarget = null;
let noteOpenRun = 0;
let toastTimer;
let chatScope = "current";
let chatBusy = false;
let currentReadingContext = { key: "list", label: "", text: "" };
const chatConversations = { current: [], library: [] };
const readingLibrary = new ReadingLibrary(chrome.storage.local);
const listScrollPositions = new Map();
const $ = (id) => document.getElementById(id);

init();

async function init() {
  const stored = await chrome.storage.local.get(["settings", "uiScale"]);
  settings = normalizeSettings(stored.settings);
  t = applyDocumentTranslations(document, settings);
  currentReadingContext.label = t("currentList");
  await refreshLibraryState();
  uiScale = normalizeUiScale(stored.uiScale);
  applyUiScale();
  bindEvents();
  buildOnboarding();
  if (!settings.setupCompleted) {
    showOnboarding();
    return;
  }
  await loadFeed();
}

function bindEvents() {
  document.addEventListener("keydown", handleZoomShortcut, true);
  $("translateCurrentPage").addEventListener("click", translateCurrentPage);
  $("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
  $("main").addEventListener("scroll", updateHeaderVisibility, { passive: true });
  $("refresh").addEventListener("click", () => loadFeed(true, true));
  $("back").addEventListener("click", returnFromDetail);
  $("articleBack").addEventListener("click", returnFromDetail);
  $("openLibrary").addEventListener("click", () => activeScreen === "library" ? showList() : openLibrary());
  $("libraryBack").addEventListener("click", () => showList());
  $("summarizeLibrary").addEventListener("click", () => openLibrarySummary());
  $("exportLibrary").addEventListener("click", () => libraryItems.length && $("exportDialog").showModal());
  $("exportMarkdown").addEventListener("click", () => exportLibrary("markdown"));
  $("exportJson").addEventListener("click", () => exportLibrary("json"));
  $("chatFab").addEventListener("click", () => openChat());
  $("closeChat").addEventListener("click", closeChat);
  $("chatBackdrop").addEventListener("click", closeChat);
  $("chatScopeCurrent").addEventListener("click", () => setChatScope("current"));
  $("chatScopeLibrary").addEventListener("click", () => setChatScope("library"));
  $("chatForm").addEventListener("submit", (event) => {
    event.preventDefault();
    askFromChat($("chatInput").value);
  });
  $("chatInput").addEventListener("input", autoSizeChatInput);
  $("chatInput").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      $("chatForm").requestSubmit();
    }
  });
  $("noteText").addEventListener("input", updateNoteCount);
  $("noteForm").addEventListener("submit", saveNoteFromDialog);
  $("onboardingLanguage").addEventListener("change", updateOnboardingLanguageFields);
  $("onboardingModel").addEventListener("change", updateOnboardingGuide);
  $("startReading").addEventListener("click", completeOnboarding);
  $("feeds").addEventListener("click", (event) => {
    const feed = event.target.dataset.feed;
    if (!feed || feed === activeFeed) return;
    listScrollPositions.set(activeFeed, $("main").scrollTop);
    activeFeed = feed;
    document.querySelectorAll("#feeds button").forEach((button) => button.classList.toggle("active", button === event.target));
    loadFeed();
  });
}

function handleZoomShortcut(event) {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
  let nextScale;
  if (event.key === "+" || event.key === "=") nextScale = uiScale + 0.1;
  else if (event.key === "-" || event.key === "_") nextScale = uiScale - 0.1;
  else if (event.key === "0") nextScale = DEFAULT_UI_SCALE;
  else return;
  event.preventDefault();
  event.stopPropagation();
  uiScale = normalizeUiScale(nextScale);
  applyUiScale();
  chrome.storage.local.set({ uiScale }).catch(() => {});
}

function normalizeUiScale(value) {
  const scale = Number(value);
  if (!Number.isFinite(scale)) return DEFAULT_UI_SCALE;
  return Math.min(MAX_UI_SCALE, Math.max(MIN_UI_SCALE, Math.round(scale * 10) / 10));
}

function applyUiScale() {
  const rootStyle = document.documentElement.style;
  const inversePercentage = `${100 / uiScale}%`;
  rootStyle.setProperty("--ui-scale", String(uiScale));
  rootStyle.setProperty("--ui-viewport-height", `${100 / uiScale}vh`);
  rootStyle.setProperty("--ui-viewport-width", inversePercentage);
}

function updateHeaderVisibility() {
  document.body.classList.toggle("content-scrolled", $("main").scrollTop > 24);
}

function buildOnboarding() {
  LANGUAGE_CHOICES.forEach((choice) => $("onboardingLanguage").add(new Option(choice.value === "custom" ? t("otherLanguage") : choice.label, choice.value)));
  MODEL_CHOICES.forEach((choice, index) => $("onboardingModel").add(new Option(modelChoiceLabel(choice), String(index))));
  $("onboardingLanguage").value = settings.targetLanguage;
  $("onboardingCustomLanguage").value = settings.customTargetLanguage;
  $("onboardingModel").value = String(selectedModelIndex(settings));
  $("onboardingKey").value = settings.apiKey || "";
  $("onboardingEndpoint").value = settings.customEndpoint || "";
  $("onboardingCustomModel").value = settings.customModel || "";
  for (const [value, key] of Object.entries(TOPIC_KEYS)) {
    const node = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = value;
    input.checked = settings.topics?.includes(value) || false;
    const label = createTextElement("span", t(key));
    label.dataset.i18n = key;
    node.append(input, label);
    $("onboardingTopics").append(node);
  }
  updateOnboardingLanguageFields();
  updateOnboardingGuide();
}

function updateOnboardingGuide() {
  const choice = MODEL_CHOICES[Number($("onboardingModel").value)] || MODEL_CHOICES[0];
  const custom = choice.provider === "custom";
  const hostedChoice = choice.provider === "deepseek";
  $("onboardingCustomProvider").hidden = !custom;
  $("onboardingKeyOptional").hidden = !hostedChoice;
  if (custom) $("onboardingGuide").textContent = t("otherModelGuide");
  else if (hostedChoice) $("onboardingGuide").textContent = t("hostedQuotaNote");
  else {
    const link = createTextElement("a", t("openSite", { site: choice.keySite }));
    link.href = choice.keyUrl;
    link.target = "_blank";
    link.rel = "noreferrer";
    $("onboardingGuide").replaceChildren(`${t("noKey")} `, link, `. ${t("endpointAutomatic")}`);
  }
}

function updateOnboardingLanguageFields() {
  const custom = $("onboardingLanguage").value === "custom";
  $("onboardingCustomLanguageField").hidden = !custom;
  t = applyDocumentTranslations(document, { targetLanguage: $("onboardingLanguage").value });
  refreshOnboardingLabels();
  updateOnboardingGuide();
  $("onboardingError").textContent = custom ? t("targetFallback") : "";
}

function modelChoiceLabel(choice) {
  return choice.provider === "custom" ? t("customProvider") : choice.label;
}

function refreshOnboardingLabels() {
  [...$("onboardingLanguage").options].forEach((option, index) => { option.textContent = LANGUAGE_CHOICES[index].value === "custom" ? t("otherLanguage") : LANGUAGE_CHOICES[index].label; });
  [...$("onboardingModel").options].forEach((option, index) => { option.textContent = modelChoiceLabel(MODEL_CHOICES[index]); });
  document.querySelectorAll("#onboardingTopics [data-i18n]").forEach((node) => { node.textContent = t(node.dataset.i18n); });
}

function showOnboarding() {
  $("onboarding").hidden = false;
  $("feeds").hidden = true;
  $("stories").hidden = true;
  $("loading").hidden = true;
  $("refresh").closest("footer").hidden = true;
  $("openLibrary").hidden = true;
  $("chatFab").hidden = true;
}

async function completeOnboarding() {
  const apiKey = $("onboardingKey").value.trim();
  const choice = MODEL_CHOICES[Number($("onboardingModel").value)] || MODEL_CHOICES[0];
  const hosted = choice.provider === "deepseek" && !apiKey;
  if (!hosted && !apiKey) return setOnboardingError(t("keyRequired"));
  if (apiKey && !/^[\x21-\x7E]+$/.test(apiKey)) return setOnboardingError(t("keyInvalid"));
  try {
    settings = validateConfiguration({
      ...settings,
      targetLanguage: $("onboardingLanguage").value,
      customTargetLanguage: $("onboardingCustomLanguage").value,
      provider: choice.provider,
      model: choice.model,
      apiKey,
      useHostedGateway: hosted,
      customEndpoint: $("onboardingEndpoint").value,
      customModel: $("onboardingCustomModel").value,
      topics: [...document.querySelectorAll('#onboardingTopics input:checked')].map((input) => input.value),
      topicMode: "favorites",
      autoTranslateTitles: true,
      showOriginal: true,
      cacheDays: Number(settings.cacheDays) || 30,
      maxCacheEntries: Number(settings.maxCacheEntries) || 5000,
      setupCompleted: true
    });
    if (choice.provider === "custom") {
      const granted = await chrome.permissions.request({ origins: [customEndpointPermission(settings.customEndpoint)] });
      if (!granted) return setOnboardingError(t("endpointPermissionDenied"));
    }
  } catch (error) {
    return setOnboardingError(error.message);
  }
  await chrome.storage.local.set({ settings });
  $("onboarding").hidden = true;
  $("feeds").hidden = false;
  $("stories").hidden = false;
  $("refresh").closest("footer").hidden = false;
  $("openLibrary").hidden = false;
  $("chatFab").hidden = false;
  await loadFeed();
}

function setOnboardingError(message) {
  $("onboardingError").textContent = message;
}

async function loadFeed(force = false, preserveScroll = false) {
  const run = ++feedRun;
  if (preserveScroll && !$("stories").hidden) listScrollPositions.set(activeFeed, $("main").scrollTop);
  feedNotice = { text: "", type: "" };
  fetchingFeed = true;
  showList(preserveScroll);
  try {
    if (activeFeed === "favorites" && !settings.topics?.length) {
      stories = [];
      renderStories();
      updateListReadingContext();
      setFeedNotice(t("topicsMissing"), "setup");
      $("updated").textContent = "";
      return;
    }
    const sourceFeed = activeFeed === "favorites" ? "topstories" : activeFeed;
    const fetchCount = activeFeed === "favorites" ? 80 : PAGE_SIZE;
    const cacheKey = `feed:${sourceFeed}:${fetchCount}`;
    const cached = await chrome.storage.local.get(cacheKey);
    if (run !== feedRun) return;
    const fresh = !force && cached[cacheKey] && Date.now() - cached[cacheKey].savedAt < 300000;
    let items;
    if (fresh) items = cached[cacheKey].stories;
    else {
      const ids = await fetchJson(`${API}/${sourceFeed}.json`);
      if (run !== feedRun) return;
      const fetched = await Promise.all(ids.slice(0, fetchCount).map((id) => fetchJson(`${API}/item/${id}.json`)));
      if (run !== feedRun) return;
      items = fetched.filter((item) => item && !item.deleted && !item.dead);
      await chrome.storage.local.set({ [cacheKey]: { savedAt: Date.now(), stories: items } });
    }
    if (run !== feedRun) return;
    stories = activeFeed === "favorites" ? items.filter((story) => matchesTopics(story.title)).slice(0, PAGE_SIZE) : items;
    fetchingFeed = false;
    renderStories();
    updateListReadingContext();
    if (activeFeed === "favorites" && !stories.length) setFeedNotice(t("noTopicMatches"), "setup");
    else if (hasModelAccess(settings)) await translateStoryTitles(run);
    else setFeedNotice(t("translationSetup", { language: resolveTargetLanguage(settings).label }), "setup");
    if (run !== feedRun) return;
    $("updated").textContent = fresh ? t("cachedFiveMinutes") : t("updatedAt", { time: t.date(new Date(), { hour: "2-digit", minute: "2-digit" }) });
  } catch (error) {
    if (run === feedRun) setFeedNotice(t("fetchFailed", { error: localizeBackendError(error.message) }), "error");
  } finally {
    if (run === feedRun) {
      fetchingFeed = false;
      if (activeScreen === "list") setLoading(false);
    }
  }
}

function setFeedNotice(text, type) {
  feedNotice = { text, type };
  if (activeScreen === "list") setNotice(text, type);
}

function renderStories() {
  $("stories").replaceChildren();
  stories.forEach((story, index) => {
    const item = document.createElement("li");
    const rank = document.createElement("span");
    rank.className = "rank";
    rank.textContent = `${index + 1}.`;
    const content = document.createElement("div");
    content.className = "story-content";
    const title = document.createElement("a");
    title.className = "story-title";
    title.href = story.url || `https://news.ycombinator.com/item?id=${story.id}`;
    title.textContent = story.title;
    title.dataset.storyId = story.id;
    title.addEventListener("click", (event) => {
      event.preventDefault();
      story.url ? openArticle(story) : openDiscussion(story);
    });
    const original = document.createElement("span");
    original.className = "original-title";
    original.textContent = story.title;
    original.hidden = true;
    const meta = document.createElement("div");
    meta.className = "meta";
    const domain = story.url ? safeDomain(story.url) : "news.ycombinator.com";
    for (const value of [t("points", { count: t.number(story.score || 0) }), story.by || "", relativeTime(story.time), domain]) {
      meta.append(createTextElement("span", value));
    }
    const discussion = document.createElement("button");
    discussion.className = "discussion-button";
    discussion.textContent = t("comments", { count: t.number(story.descendants || 0) });
    discussion.addEventListener("click", () => openDiscussion(story));
    const bookmark = createBookmarkButton(story);
    meta.append(discussion);
    content.append(title, original, meta, bookmark);
    item.append(rank, content);
    $("stories").append(item);
  });
}

async function translateStoryTitles(run) {
  const titles = stories.map((story) => story.title);
  try {
    const translations = await translateWithProgress(titles, t("translateTitles"), 5, { feed: run });
    if (run !== feedRun) return;
    translations.forEach((translated, index) => {
      stories[index]._translatedTitle = translated;
      const link = document.querySelector(`[data-story-id="${stories[index].id}"]`);
      if (!link) return;
      link.textContent = translated;
      link.nextElementSibling.hidden = translated === stories[index].title;
    });
    updateListReadingContext();
  } catch (error) {
    if (run === feedRun) setFeedNotice(t("translationFallback", { error: localizeBackendError(error.message) }), "error");
  }
}

async function openDiscussion(story, run = beginNavigation(), saved = savedById.get(String(story.id))) {
  const bookmark = { saved };
  enterDetailView("discussion");
  $("discussionStory").replaceChildren();
  const title = document.createElement("h1");
  const translatedTitle = document.querySelector(`[data-story-id="${story.id}"]`)?.textContent || story._translatedTitle || "";
  title.textContent = translatedTitle || story.title;
  $("discussionStory").append(title);
  const storyText = story.text ? htmlToText(story.text) : "";
  story._translatedTitle = translatedTitle !== story.title ? translatedTitle : story._translatedTitle || "";
  if (!story.url) story._libraryExcerpt = storyText;
  let storyBody = null;
  if (story.text) {
    storyBody = document.createElement("p");
    storyBody.textContent = storyText;
    $("discussionStory").append(storyBody);
  }
  $("discussionStory").append(createDetailActions(story, bookmark));
  setReadingContext(`discussion:${story.id}`, t("discussion", { title: title.textContent }), [story.title, storyText].filter(Boolean).join("\n\n"));
  $("comments").replaceChildren();
  setLoading(true, t("fetchingDiscussion"));
  try {
    const comments = await fetchComments(story.kids || []);
    if (run !== detailRun) return;
    if (!comments.length) $("comments").textContent = t("noDiscussion");
    else comments.forEach((comment) => renderComment(comment, htmlToText(comment.text || "")));
    const discussionContext = [story.title, storyText, ...comments.map((comment) => `${comment.by || t("anonymous")}: ${htmlToText(comment.text || "")}`)].filter(Boolean).join("\n\n");
    setReadingContext(`discussion:${story.id}`, t("discussion", { title: title.textContent }), discussionContext);
    // Original Ask HN comments are useful even if the model fails. Never
    // replace an external article with the discussion about it.
    if (!story.url) {
      story._libraryExcerpt = limitReadingText(discussionContext);
      // A failed or delayed local write must not prevent translation.
      enrichSavedItem(story, bookmark).catch(error => {
        if (run === detailRun) setNotice(t("bookmarkFailed", { error: localizeBackendError(error.message) }), "error");
      });
    }
    if (hasModelAccess(settings) && (storyText || comments.length)) {
      const inputs = [...(storyText ? [storyText] : []), ...comments.map((comment) => htmlToText(comment.text || ""))];
      const translations = await translateWithProgress(inputs, storyText ? t("translatingDiscussion") : t("translatingComments"), 3, { detail: run });
      if (run !== detailRun) return;
      let commentOffset = 0;
      if (storyText && storyBody) {
        storyBody.textContent = translations[0];
        commentOffset = 1;
        const source = createOriginalDetails(t("viewOriginalPost"), storyText);
        source.className = "story-original";
        $("discussionStory").append(source);
      }
      $("comments").replaceChildren();
      if (!comments.length) $("comments").textContent = t("noDiscussion");
      else comments.forEach((comment, index) => renderComment(comment, translations[index + commentOffset], htmlToText(comment.text || "")));
    }
  } catch (error) {
    if (run === detailRun) setNotice(t("discussionFailed", { error: localizeBackendError(error.message) }), "error");
  } finally {
    if (run === detailRun) setLoading(false);
  }
}

async function openArticle(story) {
  const run = beginNavigation();
  const bookmark = { saved: savedById.get(String(story.id)) };
  let url;
  try { url = new URL(story.url); } catch { return setNotice(t("invalidArticleUrl"), "error"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") return setNotice(t("unreadableLink"), "error");
  const permissions = [`${url.protocol}//${url.host}/*`];
  const alternateProtocol = url.protocol === "https:" ? "http:" : "https:";
  if (!url.port) permissions.push(`${alternateProtocol}//${url.host}/*`);
  const granted = await chrome.permissions.request({ origins: permissions }).catch(() => false);
  if (run !== detailRun) return;
  if (!granted) return setNotice(t("articlePermission"), "error");

  enterDetailView("articleReader");
  $("articleContent").replaceChildren();
  setReadingContext(`article:${story.id}`, t("article", { title: story._translatedTitle || story.title }), story.title);
  setLoading(true, t("fetchingArticle"));
  let article;
  try {
    try {
      const response = await fetchArticle(story.url);
      if (run !== detailRun) return;
      article = extractArticle(response.html, response.finalUrl || story.url, story.title);
      if (article.needsStyleCheck) {
        setLoading(true, t("renderingArticle"));
        try {
          article = await renderArticle(story.url);
        } catch (error) {
          // A changed URL is terminal. Other render failures leave the
          // conservative static excerpt and its partial-content warning.
          if (error.terminal) throw error;
        }
      }
    } catch (fetchOrParseError) {
      if (run !== detailRun) return;
      if (fetchOrParseError.terminal) throw fetchOrParseError;
      setLoading(true, t("renderingArticle"));
      try {
        article = await renderArticle(story.url);
      } catch (backgroundError) {
        if (run !== detailRun) return;
        if (backgroundError.terminal) throw backgroundError;
        setLoading(true, t("interactiveArticle"));
        article = await renderArticleInteractively(story.url);
      }
    }
  } catch (error) {
    if (run === detailRun) renderArticleFailure(story, error.message);
    return;
  } finally {
    if (run === detailRun) setLoading(false);
  }
  if (run !== detailRun) return;
  const articleUrl = article.finalUrl || story.url;
  const original = article.blocks.join("\n\n");
  const context = `${article.title}\n\n${original}`;
  const canTranslate = block => block.length <= TRANSLATION_BATCH_LIMIT;
  const translatable = article.blocks.filter(canTranslate);
  const header = {
    story, bookmark,
    truncated: article.truncated,
    contextLimited: context.length > READING_TEXT_LIMIT,
    longRows: translatable.length !== article.blocks.length
  };
  story._libraryExcerpt = limitReadingText(original);
  renderArticleHeader(article.title, articleUrl, "", header);
  renderArticleBody(article.blocks, []);
  setReadingContext(`article:${story.id}`, t("article", { title: story._translatedTitle || article.title }), limitReadingText(context));
  if (hasModelAccess(settings)) {
    try {
      const [translatedTitle, ...translated] = await translateWithProgress([article.title, ...translatable], t("translatingArticle"), 3, { detail: run });
      if (run !== detailRun) return;
      let index = 0;
      const translations = article.blocks.map(block => canTranslate(block) ? translated[index++] : block);
      story._translatedTitle = translatedTitle;
      $("articleContent").replaceChildren();
      renderArticleHeader(translatedTitle, articleUrl, article.title, header);
      renderArticleBody(translations, article.blocks);
    } catch (error) {
      if (run !== detailRun) return;
      setNotice(t("translationFallback", { error: localizeBackendError(error.message) }), "error");
    }
  } else {
    setNotice(t("noTranslationKey"), "setup");
  }
  await enrichSavedItem(story, bookmark).catch((error) => showToast(error.message));
}

async function translateCurrentPage() {
  const granted = await chrome.permissions.request({ origins: ["https://*/*", "http://*/*"] });
  if (!granted) return setNotice(t("pagePermission"), "error");

  const button = $("translateCurrentPage");
  const label = button.querySelector("b");
  clearTimeout(currentPageLabelTimer);
  button.disabled = true;
  label.textContent = t("readingPage");
  try {
    const page = await extractActivePage();
    label.textContent = t("translatingPage");
    const translations = await translateWithProgress(page.items.map((item) => item.text), t("translatingCurrentPage"), 3);
    const items = page.items.map((item, index) => ({ id: item.id, translation: translations[index] }));
    const result = await applyActivePageTranslations(page.tabId, items);
    label.textContent = t("shownSections", { count: t.number(result.applied) });
    currentPageLabelTimer = setTimeout(() => { label.textContent = t("translatePage"); }, 1800);
  } catch (error) {
    setNotice(t("pageTranslationFailed", { error: localizeBackendError(error.message) }), "error");
    label.textContent = t("translatePage");
  } finally {
    button.disabled = false;
  }
}

async function requestBackground(message, fallbackError) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) throw Object.assign(new Error(response?.error || fallbackError), { terminal: response?.terminal });
  return response;
}

function extractActivePage() {
  return requestBackground({ type: "EXTRACT_ACTIVE_PAGE" }, "当前网页正文提取失败");
}

function applyActivePageTranslations(tabId, items) {
  return requestBackground({ type: "APPLY_ACTIVE_PAGE_TRANSLATIONS", tabId, items }, "无法在当前网页显示译文");
}

function fetchArticle(url) {
  return requestBackground({ type: "FETCH_ARTICLE", url }, "文章读取失败");
}

function renderArticle(url) {
  return requestBackground({ type: "RENDER_ARTICLE", url }, "后台渲染文章失败");
}

function renderArticleInteractively(url) {
  return requestBackground({ type: "RENDER_ARTICLE_INTERACTIVE", url }, "可见网页读取失败");
}

function extractArticle(html, finalUrl, fallbackTitle) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const article = extractArticleDocument(doc, finalUrl, fallbackTitle);
  if (!articleIsReadable(article)) throw new Error("没有从页面中识别出足够的正文");
  return article;
}

function renderArticleHeader(title, url, originalTitle, { story, bookmark, truncated, contextLimited, longRows }) {
  const heading = document.createElement("h1");
  heading.textContent = title;
  const original = document.createElement("div");
  original.className = "article-original-title";
  original.textContent = originalTitle;
  original.hidden = !originalTitle || originalTitle === title;
  const source = document.createElement("a");
  source.className = "article-source";
  source.href = url;
  source.target = "_blank";
  source.rel = "noreferrer";
  source.textContent = t("originalSource", { domain: safeDomain(url) });
  $("articleContent").append(heading, original, source);
  for (const [visible, key, className] of [
    [truncated, "partialArticle", "article-truncated"],
    [contextLimited, "partialContext", "article-context-limit"],
    [longRows, "originalRows", "article-original-rows"]
  ]) {
    if (!visible) continue;
    const note = createTextElement("div", t(key));
    note.className = className;
    $("articleContent").append(note);
  }
  $("articleContent").append(createDetailActions(story, bookmark));
}

function renderArticleBody(translations, originals) {
  translations.forEach((translation, index) => {
    const paragraph = document.createElement("p");
    paragraph.textContent = translation;
    $("articleContent").append(paragraph);
    if (originals[index] && originals[index] !== translation) {
      const details = createOriginalDetails(t("original"), originals[index]);
      $("articleContent").append(details);
    }
  });
}

function renderArticleFailure(story, message) {
  $("articleContent").replaceChildren();
  const heading = document.createElement("h1");
  heading.textContent = story.title;
  const error = document.createElement("p");
  error.className = "reader-error";
  error.textContent = t("readFailed", { error: localizeBackendError(message, "unreadableLink") });
  const link = document.createElement("a");
  link.className = "article-source";
  link.href = story.url;
  link.target = "_blank";
  link.rel = "noreferrer";
  link.textContent = t("openOriginal");
  $("articleContent").append(heading, error, link, createDetailActions(story));
}

async function fetchComments(ids) {
  const queue = [...ids];
  const result = [];
  while (queue.length && result.length < COMMENT_LIMIT) {
    const batch = queue.splice(0, Math.min(10, COMMENT_LIMIT - result.length));
    const items = await Promise.all(batch.map((id) => fetchJson(`${API}/item/${id}.json`)));
    for (const item of items) {
      if (item && !item.deleted && !item.dead && item.text) result.push(item);
    }
  }
  return result;
}

function renderComment(comment, text, original = "") {
  const node = document.createElement("article");
  node.className = "comment";
  const avatar = document.createElement("span");
  avatar.className = "comment-avatar";
  avatar.textContent = (comment.by || "?").slice(0, 1).toUpperCase();
  const content = document.createElement("div");
  content.className = "comment-content";
  const meta = document.createElement("div");
  meta.className = "comment-meta";
  meta.textContent = `${comment.by || t("anonymous")} · ${relativeTime(comment.time)}`;
  const body = document.createElement("p");
  body.textContent = text;
  content.append(meta, body);
  if (original && original !== text) {
    const source = createOriginalDetails(t("original"), original);
    content.append(source);
  }
  node.append(avatar, content);
  $("comments").append(node);
}

// Claim the selection before any permission prompt or saved-post lookup can race it.
function beginNavigation() {
  noteOpenRun++;
  hideProgress(progressRun);
  setLoading(false);
  setNotice("");
  return ++detailRun;
}

function enterDetailView(view) {
  detailReturnScreen = activeScreen === "library" ? "library" : "list";
  if (activeScreen === "list") listScrollPositions.set(activeFeed, $("main").scrollTop);
  activeScreen = "detail";
  $("main").scrollTop = 0;
  $("library").hidden = true;
  $("stories").hidden = true;
  $("feeds").hidden = true;
  $("discussion").hidden = view !== "discussion";
  $("articleReader").hidden = view !== "articleReader";
  $("openLibrary").classList.remove("active");
  updateHeaderVisibility();
}

function showList(restoreScroll = true) {
  beginNavigation();
  activeScreen = "list";
  setNotice(feedNotice.text, feedNotice.type);
  setLoading(fetchingFeed, t("fetching"));
  $("stories").hidden = false;
  $("discussion").hidden = true;
  $("articleReader").hidden = true;
  $("library").hidden = true;
  $("feeds").hidden = false;
  $("openLibrary").classList.remove("active");
  $("refresh").closest("footer").hidden = false;
  updateListReadingContext();
  const targetScroll = restoreScroll ? listScrollPositions.get(activeFeed) || 0 : 0;
  if (!restoreScroll) listScrollPositions.set(activeFeed, 0);
  requestAnimationFrame(() => {
    $("main").scrollTop = targetScroll;
    updateHeaderVisibility();
  });
}

function returnFromDetail() {
  if (detailReturnScreen === "library") openLibrary();
  else showList();
}

async function translate(texts) {
  try {
    return (await requestBackground({ type: "TRANSLATE", texts }, t("translateFailed"))).translations;
  } catch (error) {
    throw new Error(localizeBackendError(error.message));
  }
}

async function sendAsk(context, history) {
  try {
    return (await requestBackground({ type: "ASK", context, history }, t("followupFailed"))).answer;
  } catch (error) {
    throw new Error(localizeBackendError(error.message));
  }
}

function createBookmarkButton(story) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "bookmark-button";
  button.dataset.bookmarkId = String(story.id);
  button.append(createActionIcon("bookmark"));
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleBookmark(story);
  });
  syncBookmarkButton(button, String(story.id));
  return button;
}

function createDetailActions(story, target) {
  const actions = document.createElement("div");
  actions.className = "detail-actions";
  const bookmark = document.createElement("button");
  bookmark.type = "button";
  bookmark.dataset.bookmarkId = String(story.id);
  const bookmarkIcon = createActionIcon("bookmark");
  bookmarkIcon.classList.add("bookmark-shape");
  bookmark.append(bookmarkIcon, createTextElement("span", t("bookmark")));
  bookmark.addEventListener("click", () => toggleBookmark(story, target));
  const note = document.createElement("button");
  note.type = "button";
  note.append(createActionIcon("note"), createTextElement("span", t("note")));
  note.addEventListener("click", () => openNoteEditor(story, target));
  actions.append(bookmark, note);
  syncBookmarkButton(bookmark, String(story.id));
  return actions;
}

function saveBookmark(item, target) {
  // Bind follow-up content only to a record created by this reading session.
  // A duplicate save from a stale window must never adopt someone else's record.
  const pending = readingLibrary.save(item, {
    ifAbsent: true,
    onCreate(saved) { if (target) target.saved = saved; }
  });
  if (target) target.pending = pending;
  return pending;
}

async function toggleBookmark(story, target) {
  try {
    const id = String(story.id);
    const existing = savedById.get(id);
    if (existing) {
      const latest = await readingLibrary.get(id);
      if (!sameLibraryRecord(existing, latest)) throw new LibraryConflictError();
      if (latest.note && !confirm(t("confirmRemoveNote"))) return;
      await readingLibrary.remove(id, { expected: latest });
      showToast(t("bookmarkRemoved"));
    } else {
      const translatedTitle = story._translatedTitle || document.querySelector(`[data-story-id="${id}"]`)?.textContent || "";
      const item = libraryItemFromStory(story, {
        translatedTitle: translatedTitle === story.title ? "" : translatedTitle,
        excerpt: story._libraryExcerpt || htmlToText(story.text || "")
      });
      await saveBookmark(item, target);
      showToast(t("bookmarkedLocal"));
    }
    await refreshLibraryState(true);
  } catch (error) {
    if (error instanceof LibraryConflictError) {
      await refreshLibraryState(true);
      showToast(t("bookmarkChanged"));
    } else showToast(t("bookmarkFailed", { error: localizeBackendError(error.message) }));
  }
}

function syncBookmarkButton(button, id) {
  const saved = savedById.has(String(id));
  button.classList.toggle("saved", saved);
  button.setAttribute("aria-pressed", String(saved));
  button.title = saved ? t("removeBookmark") : t("bookmark");
  button.setAttribute("aria-label", button.title);
  const label = button.querySelector("span");
  if (label) label.textContent = saved ? t("bookmarked") : t("bookmark");
}

function syncAllBookmarkButtons() {
  document.querySelectorAll("[data-bookmark-id]").forEach((button) => syncBookmarkButton(button, button.dataset.bookmarkId));
}

async function refreshLibraryState(changed = false) {
  libraryItems = await readingLibrary.list();
  savedById = new Map(libraryItems.map((item) => [String(item.id), item]));
  const badge = $("libraryBadge");
  badge.textContent = libraryItems.length > 99 ? "99+" : String(libraryItems.length);
  badge.hidden = libraryItems.length === 0;
  syncAllBookmarkButtons();
  if (changed) chatConversations.library = [];
  if (activeScreen === "library") await renderLibrary();
  if (chatScope === "library" && $("chatDrawer").classList.contains("open")) renderChat();
}

async function enrichSavedItem(story, target) {
  if (target.pending) await target.pending.catch(() => {});
  const saved = target.saved;
  if (!saved || (story.url && story.url !== saved.url)) return;
  const patch = {};
  if (story._translatedTitle) patch.translatedTitle = story._translatedTitle;
  if (story._libraryExcerpt) patch.excerpt = story._libraryExcerpt;
  await readingLibrary.update(saved.id, patch, { ifPresent: true, expected: saved });
  await refreshLibraryState(true);
}

async function openLibrary() {
  const run = beginNavigation();
  await refreshLibraryState();
  if (run !== detailRun) return;
  activeScreen = "library";
  $("stories").hidden = true;
  $("discussion").hidden = true;
  $("articleReader").hidden = true;
  $("feeds").hidden = true;
  $("library").hidden = false;
  $("openLibrary").classList.add("active");
  $("refresh").closest("footer").hidden = true;
  $("main").scrollTop = 0;
  updateHeaderVisibility();
  await renderLibrary();
  if (run !== detailRun) return;
  setReadingContext("library-view", t("library"), buildLibraryContext(libraryItems));
}

async function renderLibrary() {
  const list = $("libraryItems");
  list.replaceChildren();
  $("libraryEmpty").hidden = libraryItems.length > 0;
  $("summarizeLibrary").disabled = libraryItems.length === 0;
  $("exportLibrary").disabled = libraryItems.length === 0;
  const bytes = await readingLibrary.bytesInUse().catch(() => null);
  $("libraryStats").textContent = t("itemsStored", { count: t.number(libraryItems.length), size: bytes === null ? "" : ` · ${formatBytes(bytes)}` });

  libraryItems.forEach((item) => {
    const card = document.createElement("li");
    card.className = "library-card";
    const top = document.createElement("div");
    top.className = "library-card-top";
    const title = document.createElement("button");
    title.type = "button";
    title.className = "library-card-title";
    title.textContent = item.translatedTitle || item.title;
    title.addEventListener("click", () => openSavedItem(item));
    top.append(title);
    const original = document.createElement("div");
    original.className = "library-card-original";
    original.textContent = item.translatedTitle && item.translatedTitle !== item.title ? item.title : "";
    original.hidden = !original.textContent;
    const meta = document.createElement("div");
    meta.className = "library-card-meta";
    meta.textContent = `${safeDomain(item.url)} · ${t("points", { count: t.number(item.score || 0) })} · ${t.date(new Date(item.savedAt))}`;
    const note = document.createElement("div");
    note.className = `library-note-preview${item.note ? "" : " empty"}`;
    note.textContent = item.note || t("noNote");
    const actions = document.createElement("div");
    actions.className = "library-card-actions";
    const read = document.createElement("button");
    read.type = "button";
    read.textContent = item.url === item.discussionUrl ? t("viewPost") : t("read");
    read.addEventListener("click", () => openSavedItem(item));
    const editNote = document.createElement("button");
    editNote.type = "button";
    editNote.textContent = item.note ? t("editNote") : t("addNote");
    editNote.addEventListener("click", () => openNoteEditor(item));
    const discussion = document.createElement("a");
    discussion.href = item.discussionUrl;
    discussion.target = "_blank";
    discussion.rel = "noreferrer";
    discussion.textContent = `${t("comments", { count: t.number(item.commentCount || 0) })} ↗`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "remove-library";
    remove.textContent = t("remove");
    remove.addEventListener("click", () => toggleBookmark(libraryItemToStory(item)));
    actions.append(read, editNote, discussion, remove);
    card.append(top, original, meta, note, actions);
    list.append(card);
  });
}

function openSavedItem(item) {
  const story = libraryItemToStory(item);
  story._translatedTitle = item.translatedTitle;
  story._libraryExcerpt = item.excerpt;
  if (story.url) openArticle(story);
  else openSavedDiscussion(item);
}

async function openSavedDiscussion(item) {
  const run = beginNavigation();
  try {
    setLoading(true, t("fetchingPost"));
    const story = await fetchJson(`${API}/item/${item.id}.json`);
    if (run !== detailRun) return;
    if (!story || story.deleted || story.dead) throw new Error(t("postUnavailable"));
    story._translatedTitle = item.translatedTitle;
    story._libraryExcerpt = item.excerpt;
    await openDiscussion(story, run, item);
  } catch (error) {
    if (run === detailRun) setNotice(t("discussionFailed", { error: localizeBackendError(error.message) }), "error");
  } finally {
    if (run === detailRun) setLoading(false);
  }
}

async function openNoteEditor(source, target) {
  const run = ++noteOpenRun;
  try {
    let item = savedById.get(String(source.id));
    if (item) {
      const latest = await readingLibrary.get(item.id);
      if (!sameLibraryRecord(item, latest)) throw new LibraryConflictError();
      item = latest;
    } else {
      // An unsaved HN post is still a story even without an external URL.
      // A library card that disappeared must not recreate a deleted bookmark.
      if (source.discussionUrl) throw new LibraryConflictError();
      item = await saveBookmark(libraryItemFromStory(source, {
        translatedTitle: source._translatedTitle || "",
        excerpt: source._libraryExcerpt || htmlToText(source.text || "")
      }), target);
      await refreshLibraryState(true);
      if (run === noteOpenRun) showToast(t("savedAddNote"));
    }
    // An earlier save may complete after navigation or after another note opened.
    if (run !== noteOpenRun) return;
    noteTarget = item;
    $("saveNote").disabled = false;
    $("noteError").textContent = "";
    $("noteError").hidden = true;
    $("noteTitle").textContent = item.translatedTitle || item.title;
    $("noteText").value = item.note || "";
    updateNoteCount();
    $("noteDialog").showModal();
    requestAnimationFrame(() => $("noteText").focus());
  } catch (error) {
    if (run !== noteOpenRun) return;
    if (error instanceof LibraryConflictError) {
      await refreshLibraryState(true);
      showToast(t("bookmarkChanged"));
    } else showToast(t("noteOpenFailed", { error: localizeBackendError(error.message) }));
  }
}

function showNoteWarning(message) {
  if (!$("noteDialog").open) return showToast(message);
  $("noteError").textContent = message;
  $("noteError").hidden = false;
}

async function saveNoteFromDialog(event) {
  if (event.submitter?.id !== "saveNote") return;
  event.preventDefault();
  const expected = noteTarget;
  if (!expected || $("saveNote").disabled) return;
  const submitted = $("noteText").value;
  $("saveNote").disabled = true;
  let saved;
  try {
    saved = await readingLibrary.update(expected.id, { note: submitted }, { expected });
  } catch (error) {
    if (noteTarget !== expected) return;
    showNoteWarning(error instanceof LibraryConflictError
      ? t("noteConflict") : t("noteSaveFailed", { error: localizeBackendError(error.message) }));
    return;
  } finally {
    if (noteTarget === expected) $("saveNote").disabled = false;
  }
  if (noteTarget !== expected) return;
  noteTarget = saved;
  $("noteError").hidden = true;
  const hasNewDraft = $("noteText").value !== submitted;
  if (!hasNewDraft) $("noteDialog").close();
  try {
    await refreshLibraryState(true);
    if (!hasNewDraft) showToast(t("noteSaved"));
  } catch {
    if (noteTarget === saved) showNoteWarning(t("noteSavedRefreshFailed"));
  }
}

function updateNoteCount() {
  $("noteCount").textContent = `${$("noteText").value.length.toLocaleString("zh-CN")} / 20,000`;
}

function exportLibrary(format) {
  const date = new Date();
  const stamp = date.toISOString().slice(0, 10);
  const isMarkdown = format === "markdown";
  const content = isMarkdown ? exportLibraryMarkdown(libraryItems, date) : exportLibraryJson(libraryItems, date);
  const blob = new Blob([content], { type: isMarkdown ? "text/markdown;charset=utf-8" : "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `hacker-news-bookmarks-${stamp}.${isMarkdown ? "md" : "json"}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  $("exportDialog").close();
  showToast(t("exported", { format: isMarkdown ? "Markdown" : "JSON" }));
}

function setReadingContext(key, label, text) {
  if (currentReadingContext.key !== key) chatConversations.current = [];
  currentReadingContext = { key, label, text: String(text || "") };
  if (chatScope === "current" && $("chatDrawer").classList.contains("open")) renderChat();
}

function updateListReadingContext() {
  if (activeScreen !== "list") return;
  const text = stories.map((story, index) => `${index + 1}. ${story._translatedTitle || story.title}\n${t("originalTitle", { title: story.title })}\n${t("points", { count: story.score || 0 })}, ${t("comments", { count: story.descendants || 0 })}, ${safeDomain(story.url || "https://news.ycombinator.com")}`).join("\n\n");
  setReadingContext(`list:${activeFeed}`, t("currentList"), text);
}

function openChat(preferredScope = activeScreen === "library" ? "library" : "current") {
  $("chatDrawer").classList.add("open");
  $("chatDrawer").setAttribute("aria-hidden", "false");
  $("chatBackdrop").hidden = false;
  $("chatFab").hidden = true;
  setChatScope(preferredScope);
  requestAnimationFrame(() => $("chatInput").focus());
}

function closeChat() {
  $("chatDrawer").classList.remove("open");
  $("chatDrawer").setAttribute("aria-hidden", "true");
  $("chatBackdrop").hidden = true;
  if (settings.setupCompleted) $("chatFab").hidden = false;
}

function setChatScope(scope) {
  chatScope = scope === "library" ? "library" : "current";
  $("chatScopeCurrent").classList.toggle("active", chatScope === "current");
  $("chatScopeLibrary").classList.toggle("active", chatScope === "library");
  renderChat();
}

function renderChat() {
  $("chatContextLabel").textContent = chatScope === "library" ? t("myBookmarksCount", { count: t.number(libraryItems.length) }) : currentReadingContext.label;
  $("chatInput").placeholder = chatScope === "library" ? t("organizePlaceholder") : t("askPlaceholder");
  const thread = $("chatThread");
  thread.replaceChildren();
  chatConversations[chatScope].forEach((turn) => addChatBubble(turn.role === "assistant" ? "ai" : "user", turn.content));
  const quick = $("chatQuick");
  quick.replaceChildren();
  const suggestions = (chatScope === "library" ? LIBRARY_QUICK_KEYS : currentQuickQuestionKeys()).map((key) => t(key));
  suggestions.forEach((question) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.textContent = question;
    chip.disabled = chatScope === "library" && libraryItems.length === 0;
    chip.addEventListener("click", () => askFromChat(question));
    quick.append(chip);
  });
  thread.scrollTop = thread.scrollHeight;
}

function currentQuickQuestionKeys() {
  if (currentReadingContext.key.startsWith("article:")) return ARTICLE_QUICK_KEYS;
  if (currentReadingContext.key.startsWith("discussion:")) return DISCUSSION_QUICK_KEYS;
  return LIST_QUICK_KEYS;
}

function addChatBubble(role, content, extraClass = "") {
  const bubble = document.createElement("div");
  bubble.className = `chat-msg ${role}${extraClass ? ` ${extraClass}` : ""}`;
  bubble.textContent = content;
  $("chatThread").append(bubble);
  return bubble;
}

async function askFromChat(question) {
  const value = String(question || "").trim();
  if (!value || chatBusy) return;
  if (chatScope === "library" && !libraryItems.length) return showToast(t("libraryEmptyAI"));
  if (!hasModelAccess(settings)) {
    addChatBubble("ai", t("configureAI"), "error");
    return;
  }
  chatBusy = true;
  const scope = chatScope;
  const conversation = chatConversations[scope];
  $("chatInput").value = "";
  autoSizeChatInput();
  $("chatInput").disabled = true;
  $("chatSend").disabled = true;
  conversation.push({ role: "user", content: value });
  addChatBubble("user", value);
  const pending = addChatBubble("ai", "", "loading");
  pending.replaceChildren(...Array.from({ length: 3 }, () => document.createElement("i")));
  $("chatThread").scrollTop = $("chatThread").scrollHeight;
  try {
    const context = scope === "library" ? buildLibraryContext(libraryItems) : currentReadingContext.text;
    const answer = await sendAsk(context, conversation);
    conversation.push({ role: "assistant", content: answer });
    pending.classList.remove("loading");
    pending.textContent = answer;
  } catch (error) {
    conversation.pop();
    pending.classList.remove("loading");
    pending.classList.add("error");
    pending.textContent = t("answerFailed", { error: localizeBackendError(error.message) });
  } finally {
    chatBusy = false;
    $("chatInput").disabled = false;
    $("chatSend").disabled = false;
    $("chatInput").focus();
    $("chatThread").scrollTop = $("chatThread").scrollHeight;
  }
}

function openLibrarySummary() {
  openChat("library");
  askFromChat(t("organizeLibraryPrompt"));
}

function autoSizeChatInput() {
  const input = $("chatInput");
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 96)}px`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function showToast(message) {
  clearTimeout(toastTimer);
  $("toast").textContent = message;
  $("toast").hidden = false;
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 1800);
}

async function translateWithProgress(texts, label, maxItems, { detail, feed } = {}) {
  if (!texts.length) return [];
  const run = feed !== undefined && activeScreen !== "list" ? null : startProgress(label, texts.length);
  const isCurrent = () => (detail === undefined || detail === detailRun) && (feed === undefined || feed === feedRun);
  const batches = [];
  for (let start = 0; start < texts.length;) {
    const items = [];
    let characters = 0;
    while (start < texts.length && items.length < maxItems) {
      const next = texts[start];
      if (items.length && characters + next.length > TRANSLATION_BATCH_LIMIT) break;
      items.push(next);
      characters += next.length;
      start++;
    }
    batches.push(items);
  }

  const batchResults = new Array(batches.length);
  let nextBatch = 0;
  let completed = 0;
  let failure = null;
  try {
    const worker = async () => {
      while (!failure && isCurrent()) {
        const index = nextBatch++;
        if (index >= batches.length) return;
        const batch = batches[index];
        try {
          batchResults[index] = await translate(batch);
          completed += batch.length;
          updateProgress(run, label, completed, texts.length);
        } catch (error) {
          failure = error;
          throw error;
        }
      }
    };
    const workerCount = Math.min(TRANSLATION_CONCURRENCY, batches.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (isCurrent() && run !== null) finishProgress(run, label, texts.length);
    return batchResults.flat();
  } catch (error) {
    hideProgress(run);
    throw error;
  }
}

function startProgress(label, total) {
  const run = ++progressRun;
  setLoading(false);
  $("translationProgress").hidden = false;
  $("progressBar").value = 0;
  $("progressLabel").textContent = `${label} 0/${total}`;
  $("progressText").textContent = "0%";
  return run;
}

function updateProgress(run, label, completed, total) {
  if (run !== progressRun) return;
  const percent = Math.round(completed / total * 100);
  $("progressBar").value = percent;
  $("progressLabel").textContent = `${label} ${completed}/${total}`;
  $("progressText").textContent = `${percent}%`;
}

function finishProgress(run, label, total) {
  updateProgress(run, label, total, total);
  setTimeout(() => hideProgress(run), 700);
}

function hideProgress(run) {
  if (run === progressRun) $("translationProgress").hidden = true;
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function matchesTopics(title) {
  if (!settings.topics?.length) return false;
  const lower = title.toLowerCase();
  return settings.topics.some((topic) => TOPICS[topic]?.some((keyword) => lower.includes(keyword)));
}

function htmlToText(html) {
  const documentNode = new DOMParser().parseFromString(html, "text/html");
  // HN often starts with bare text and inline links, then uses <p> for later paragraphs.
  const body = documentNode.body;
  body.querySelectorAll("script,style,noscript").forEach((node) => node.remove());
  body.querySelectorAll("br").forEach((node) => node.replaceWith("\n"));
  body.querySelectorAll("p,li,blockquote,pre").forEach((node) => {
    node.before("\n\n");
    node.after("\n\n");
  });
  return body.textContent.replace(/\n{3,}/g, "\n\n").trim();
}

function safeDomain(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return t("externalLink"); }
}

function relativeTime(timestamp) {
  const seconds = Math.max(1, Math.floor(Date.now() / 1000 - Number(timestamp || 0)));
  if (seconds < 60) return t("justNow");
  if (seconds < 3600) return t("minutesAgo", { count: t.number(Math.floor(seconds / 60)) });
  if (seconds < 86400) return t("hoursAgo", { count: t.number(Math.floor(seconds / 3600)) });
  return t("daysAgo", { count: t.number(Math.floor(seconds / 86400)) });
}

function localizeBackendError(message, fallback = "translateFailed") {
  const text = String(message || "");
  if (t.locale === "zh-CN" || t.locale === "zh-TW" || !/[\u3400-\u9fff]/.test(text)) return text;
  return text.match(/\bHTTP\s+\d{3}\b/i)?.[0] || t(fallback);
}

function createTextElement(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

function createOriginalDetails(label, text) {
  const details = document.createElement("details");
  details.append(createTextElement("summary", label), createTextElement("p", text));
  return details;
}

function createActionIcon(kind) {
  const namespace = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(namespace, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(namespace, "path");
  path.setAttribute("d", kind === "note"
    ? "M4 20h4l11-11a2.8 2.8 0 0 0-4-4L4 16v4Zm9-13 4 4"
    : "M6.8 4.2c0-.8.6-1.4 1.4-1.4h7.6c.8 0 1.4.6 1.4 1.4v16l-5.2-3.4-5.2 3.4v-16Z");
  icon.append(path);
  return icon;
}

function setLoading(visible, text = "") {
  $("loading").hidden = !visible;
  if (text) $("loading").querySelector("span").textContent = text;
}

function setNotice(text, type = "") {
  $("notice").textContent = text;
  $("notice").className = type;
}
