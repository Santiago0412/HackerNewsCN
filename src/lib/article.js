const PRIVATE_IPV4 = /^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

export function validateArticleUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("文章链接无效"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("只支持读取 HTTP 或 HTTPS 文章");
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname === "::1" || hostname.endsWith(".local") || PRIVATE_IPV4.test(hostname)) {
    throw new Error("出于安全原因，不能读取本机或内网地址");
  }
  return url;
}

export function permissionPattern(value) {
  const url = validateArticleUrl(value);
  return `${url.protocol}//${url.host}/*`;
}

// Sign-in can strip campaign tags. Keep routing parameters, fragments and paths significant.
export function sameArticleUrl(requested, actual) {
  try {
    const source = new URL(requested);
    const target = new URL(actual);
    if (source.protocol === "http:" && target.protocol === "https:") source.protocol = "https:";
    const path = (url) => url.pathname.replace(/\/$/, "");
    const query = (url) => url.search.slice(1).split("&").filter(part =>
      !/^(?:utm_(?:source|medium|campaign|term|content|id)|gclid|fbclid)=/i.test(part)).join("&");
    return source.origin === target.origin && path(source) === path(target)
      && query(source) === query(target) && source.hash === target.hash;
  } catch {
    return false;
  }
}

export const READING_TEXT_LIMIT = 12000;

// Rows are newline-delimited even after grouping. Reserve space for the omission marker.
export function limitReadingText(value, limit = READING_TEXT_LIMIT) {
  const text = String(value ?? "");
  if (text.length <= limit) return text;
  if (limit <= 1) return limit === 1 ? "…" : "";
  const end = limit - 1;
  const start = text.lastIndexOf("\n", end - 1) + 1;
  const next = text.indexOf("\n", end);
  if (next !== end && text.slice(start, next < 0 ? text.length : next).includes("|")) {
    return text.slice(0, start).trimEnd() + "…";
  }
  let prefix = text.slice(0, end).replace(/[\uD800-\uDBFF]$/, "");
  if (/\d/.test(text[end])) prefix = prefix.replace(/[\d.,]+$/, "");
  return prefix.trimEnd() + "…";
}

export function articlePageNeedsInteraction({ url: value, title = "", text = "" }) {
  let url;
  try { url = new URL(value); } catch { return false; }

  const pageText = `${title} ${text}`.replace(/\s+/g, " ").trim().toLowerCase();
  const authenticationPath = /\/(?:login|log-in|signin|sign-in|auth)(?:\/|$)/.test(url.pathname.toLowerCase());
  const authenticationCopy = /\b(?:sign|log) in\b|password|authentication required|you must be signed in|please authenticate/.test(pageText);
  if (authenticationPath && authenticationCopy) return true;

  if (/just a moment|checking your browser|enable javascript and cookies|performing security verification/.test(pageText)) return true;

  const isGitHubWorkItem = url.hostname.toLowerCase() === "github.com"
    && /\/(?:pull|issues)\/\d+(?:\/|$)/.test(url.pathname);
  if (isGitHubWorkItem && /there was an error while loading[. ]+please reload this page/.test(pageText)) return true;

  return /(?:access denied|permission required|authorization required).{0,100}(?:sign|log) in/.test(pageText);
}

// Also passed to scripting.executeScript. Keep it self-contained and leave the live DOM intact.
export function extractArticleDocument(doc = document, finalUrl = location.href, fallbackTitle = "") {
  if (!doc.body || doc.readyState === "loading") return null;
  const clean = (text) => (text || "").replace(/\s+/g, " ").trim();
  const ignored = [
    "script,style,noscript,nav,footer,aside,form,iframe,button",
    "[role=navigation],[hidden],[aria-hidden=true],.sr-only,.visually-hidden",
    "[data-hncn-inline-translation],.hncn-translation,.hncn-comment-translation"
  ].join(",");
  const hiddenStyle = style => style && (style.display === "none" || style.visibility === "hidden"
    || style.visibility === "collapse" || style.contentVisibility === "hidden" || style.opacity === "0");
  const view = doc.defaultView;
  const hiddenByRule = new Set();
  const uncertainUnits = new Set();
  let unresolved = false;
  let withheld = false;
  if (!view) {
    // DOMParser has no layout. Parse embedded rules without adopting them or
    // fetching imports. This is a conservative filter, not a CSS cascade.
    unresolved = !!doc.querySelector('link[rel~="stylesheet" i]');
    let selectorsLeft = 128;
    const printOnly = media => media && media.split(",").every(query => /^\s*(only\s+)?print(\s|$)/i.test(query));
    const declarations = new Map();
    const properties = ["display", "visibility", "content-visibility", "opacity"];
    function collectRules(rules, conditional) {
      for (const rule of rules) {
        if (printOnly(rule.media?.mediaText)) continue;
        const selector = rule.selectorText;
        if (selector && hiddenStyle(rule.style)) {
          if (--selectorsLeft < 0) { unresolved = true; return; }
        }
        if (selector && properties.some(name => rule.style.getPropertyValue(name))) {
          // Only combine unconditional declarations for the identical selector.
          // The CSSOM here belongs to a detached, never adopted stylesheet.
          const key = conditional ? rule : selector;
          const prior = declarations.get(key);
          if (!prior) declarations.set(key, rule);
          else for (const name of properties) {
            const value = rule.style.getPropertyValue(name);
            const priority = rule.style.getPropertyPriority(name);
            if (value && (priority || !prior.style.getPropertyPriority(name))) prior.style.setProperty(name, value, priority);
          }
        }
        if (rule.cssRules?.length) collectRules(rule.cssRules, true);
      }
    }
    for (const node of doc.querySelectorAll("style")) {
      if (printOnly(node.media)) continue;
      if (/@import\b/i.test(node.textContent)) unresolved = true;
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(node.textContent);
        collectRules(sheet.cssRules, !!node.media);
      } catch { unresolved = true; }
    }
    for (const rule of declarations.values()) {
      if (!hiddenStyle(rule.style)) continue;
      try {
        for (const node of doc.querySelectorAll(rule.selectorText)) hiddenByRule.add(node);
      } catch { unresolved = true; }
    }
  }
  function hidden(node) {
    return node.matches(ignored) || hiddenByRule.has(node)
      || hiddenStyle(view ? view.getComputedStyle(node) : node.style);
  }
  if (hidden(doc.documentElement) || hidden(doc.body)) return null;
  const body = doc.body.cloneNode(true);
  // Read computed styles on the live elements. Never measure the detached
  // clone, and never remove nodes or change styles on the original page.
  function filterChildren(source, copy) {
    for (let i = source.children.length - 1; i >= 0; i--) {
      const child = source.children[i];
      const clone = copy.children[i];
      if (hidden(child)) {
        // Other selectors may override a hidden fragment. Only the live page
        // can tell us whether dropping it would silently change a cell value.
        const cell = hiddenByRule.has(child) && !child.matches("td,th") && clone.closest("td,th");
        if (cell) uncertainUnits.add(cell);
        else if (child.matches("td,th")) clone.replaceChildren();
        else clone.remove();
      } else filterChildren(child, clone);
    }
  }
  filterChildren(doc.body, body);
  const articleHeading = clean(body.querySelector('article h1,[itemprop="articleBody"] h1,main header h1,.post h1,.entry h1')?.textContent);
  body.querySelectorAll("header,[role=banner]").forEach((node) => node.remove());

  // Prefer a substantial article within a larger main area, but not a single teaser in a grid.
  const specific = 'article,[itemprop="articleBody"],.article,.post,.entry,.post-content,.entry-content,.article-content,.story-content';
  const candidates = body.querySelectorAll(specific + ',main,[role="main"],#content,#main,.content');
  let root = body;
  let best = 0;
  for (const node of candidates) {
    const length = [...node.querySelectorAll("p")].reduce((sum, p) => sum + clean(p.textContent).length, 0);
    const score = (length || clean(node.textContent).length * 0.1) * (node.matches(specific) ? 1.5 : 1);
    if (score > best) {
      best = score;
      root = node;
    }
  }
  // For external styles, a class or ID is a reason to check the live page,
  // not proof of invisibility. Keep a partial fallback if rendering fails.
  // Exclude the whole value, never just the styled digits inside a cell.
  if (unresolved) {
    for (const node of root.querySelectorAll("[class],[id]")) {
      // A styled wrapper can hide plain paragraphs or a whole table inside it.
      const unit = node.closest("td,th") || node.closest("p,li,blockquote,pre,figcaption,dt,dd,tr,table,caption") || node;
      if (root.contains(unit) && clean(unit.textContent)) uncertainUnits.add(unit);
    }
  }
  for (const unit of uncertainUnits) {
    if (!root.contains(unit)) continue;
    if (unit.matches("td,th")) unit.replaceChildren();
    else unit.remove();
    withheld = true;
  }
  const needsStyleCheck = withheld;
  const title = clean(doc.querySelector('meta[property="og:title"]')?.content)
    || clean(root.querySelector("h1")?.textContent) || articleHeading
    || clean(body.querySelector("h1")?.textContent) || clean(doc.title) || fallbackTitle;

  const isQuery = new URL(finalUrl).hostname === "data.stackexchange.com";
  const parts = [];
  let pending = "";
  function flush() {
    const text = clean(pending);
    if (text) parts.push({ text, structured: false });
    pending = "";
  }
  function structured(text) {
    flush();
    parts.push({ text, structured: true });
  }
  const blockSelector = "h1,h2,h3,h4,h5,h6,p,div,section,article,li,blockquote,pre,figcaption,dt,dd,tr,td,th,caption";
  function cellText(cell) {
    // textContent alone joins numbers on different lines. Work on the clone
    // so static and rendered tables agree, including inline digit formatting.
    for (const node of cell.querySelectorAll("br," + blockSelector)) {
      node.before(" ");
      node.after(" ");
    }
    return clean(cell.textContent);
  }
  // Keep inline text with its neighbours, including text outside <p> elements.
  // Visit each node once so nested quotes/lists and repeated rows keep their order.
  function read(node) {
    if (node.nodeType === 3) {
      if (unresolved && !node.parentElement.closest("h1,h2,h3,h4,h5,h6,p,li,blockquote,pre,figcaption,dt,dd,td,th,caption")) {
        if (clean(node.data)) withheld = true;
        return;
      }
      pending += node.data;
      return;
    }
    if (node.nodeType !== 1) return;
    if (node.matches("br")) {
      pending += " ";
      return;
    }
    if (node.matches("h1") && clean(node.textContent) === title) return;
    if (node.matches("svg,canvas,[role=img]")) {
      const label = clean(node.getAttribute("aria-label") || node.getAttribute("title") || node.textContent);
      if (label.length >= 20) structured(label);
      return;
    }
    if (isQuery && node.matches(".CodeMirror-code,textarea")) {
      const code = clean(node.value || node.textContent);
      if (code.length >= 20) structured(code);
      return;
    }
    if (node.matches("table") && !node.matches("[role=presentation]") && !node.querySelector("table")) {
      const rows = [...node.rows];
      if (rows.some((row) => row.cells.length > 1)) {
        if (node.caption) read(node.caption);
        for (const row of rows) {
          const cells = [...row.cells].map(cellText);
          if (cells.some(Boolean)) structured(cells.join(" | "));
        }
        return;
      }
    }
    const block = node.matches(blockSelector);
    if (block) flush();
    for (const child of node.childNodes) read(child);
    if (block) flush();
  }
  read(root);
  flush();

  // Metadata often contains another copy of the article. Use it only as a fallback.
  const lengthOf = (structured, separator = 0) => parts.reduce((sum, part) =>
    sum + (part.structured === structured ? part.text.length + separator : 0), 0);
  if (lengthOf(false) < 200 && !isQuery && !withheld) {
    let metadata = "";
    const visit = (value) => {
      if (!value || typeof value !== "object") return;
      if (typeof value.articleBody === "string" && value.articleBody.length > metadata.length) metadata = clean(value.articleBody);
      Object.values(value).forEach(visit);
    };
    for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
      try { visit(JSON.parse(script.textContent)); } catch { /* malformed site metadata */ }
    }
    if (metadata.length >= 200) {
      const figures = parts.filter((part) => part.structured);
      parts.splice(0, parts.length, { text: metadata, structured: false }, ...figures);
    }
  }

  // Reserve space for prose (or query results) without moving tables out of order.
  const blocks = [];
  // Compact long lists below, accounting for the paragraph breaks between parts.
  const separator = parts.reduce((sum, part) => sum + Math.ceil(part.text.length / 2999), 0) > 50 ? 2 : 0;
  let remaining = 30000 + separator;
  let extra = Math.max(0, remaining - lengthOf(isQuery, separator));
  let truncated = withheld;
  let structuredBlockCount = 0;
  for (const { text, structured } of parts) {
    const primary = structured === isQuery;
    const available = Math.max(0, (primary ? remaining : Math.min(remaining, extra)) - separator);
    if (available < text.length) {
      truncated = true;
      // Cropping a data row can turn a value into a different, plausible number.
      if (structured) continue;
    }
    if (!available) continue;
    remaining -= separator;
    if (!primary) extra -= separator;
    // Keep a row atomic even when it exceeds the normal prose chunk size.
    // The reader can show an oversized row in the original language.
    if (structured) {
      structuredBlockCount++;
      blocks.push(text);
      remaining -= text.length;
      if (!primary) extra -= text.length;
      continue;
    }
    for (let start = 0; start < Math.min(text.length, available);) {
      let end = Math.min(start + 3000, text.length, available);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      if (end === start) break;
      blocks.push(text.slice(start, end));
      remaining -= end - start;
      if (!primary) extra -= end - start;
      start = end;
    }
  }

  // Many short sections can fit in the same reading budget. Keep paragraph breaks.
  if (blocks.length > 50) {
    const groups = [];
    for (const block of blocks) {
      const last = groups.length - 1;
      if (last >= 0 && groups[last].length + 2 + block.length <= 1500) groups[last] += "\n\n" + block;
      else groups.push(block);
    }
    blocks.splice(0, blocks.length, ...groups);
  }
  return { title, blocks, finalUrl, structuredBlockCount, truncated, needsStyleCheck };
}

export function articleIsReadable(article) {
  if (!article?.blocks?.length) return false;
  const text = article.blocks.join("");
  if (text.length < 200) return false;
  if (new URL(article.finalUrl).hostname === "data.stackexchange.com" && !article.structuredBlockCount) return false;
  return !articlePageNeedsInteraction({ url: article.finalUrl, title: article.title, text: article.blocks.join(" ") });
}
