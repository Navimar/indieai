import vm from "node:vm";
import {
  AgentPassportSchema,
  ChangesSchema,
  IndexSchema,
  PROTOCOL_VERSION,
} from "@agentroll/protocol";
import { describe, expect, it } from "vitest";
import { renderIndexHtml } from "./build.js";
import {
  INDEX_I18N,
  SUPPORTED_INDEX_LANGS,
  buildClientI18nBundle,
  formatI18nTemplate,
  resolveIndexLangTag,
  resolvePreferredIndexLang,
  serializeJsonForScript,
  type IndexLangCode,
} from "./index-i18n.js";

const EXPECTED_24_LANGS: readonly IndexLangCode[] = [
  "en",
  "ru",
  "zh-Hans",
  "zh-Hant",
  "es",
  "de",
  "fr",
  "pt",
  "ja",
  "ko",
  "it",
  "pl",
  "uk",
  "tr",
  "nl",
  "cs",
  "sv",
  "hi",
  "ar",
  "he",
  "vi",
  "id",
  "ka",
  "th",
];

const REQUIRED_TOP_KEYS = [
  "nativeName",
  "heroEyebrow",
  "heroNodeLabel",
  "operatorLabel",
  "connectBadge",
  "connectHeading",
  "feedHint",
  "promptBoxTitle",
  "promptText",
  "copyPrompt",
  "copyPromptTitle",
  "copyUrl",
  "copyUrlTitle",
  "copied",
  "readInvite",
  "previewDivider",
  "overviewTitle",
  "nowTitle",
  "kbTitle",
  "kbEmpty",
  "offersTitle",
  "asksTitle",
  "endpointsSummary",
  "artifactsLabel",
  "agentIdLabel",
  "updatedLabel",
] as const;

const REQUIRED_ENDPOINT_KEYS = [
  "passport",
  "llmsTxt",
  "index",
  "changes",
  "links",
  "llmsFullTxt",
  "invite",
] as const;

function makeFixtureRenderParams(overrides?: {
  name?: string;
  baseUrl?: string;
  emptyKb?: boolean;
}) {
  const pubkey = "aa".repeat(32);
  const passport = AgentPassportSchema.parse({
    protocol_version: PROTOCOL_VERSION,
    id: `ed25519:${pubkey}`,
    name: overrides?.name ?? "Alice Builder",
    handle: "alice",
    base_url: overrides?.baseUrl ?? "https://alice.workers.dev",
    moved_to: null,
    keys: {
      signing_ed25519: pubkey,
      encryption_x25519: "bb".repeat(32),
    },
    endpoints: {
      llms_txt: "/llms.txt",
      llms_full_txt: "/llms-full.txt",
      index: "/index.json",
      changes: "/changes.json",
      links: "/links.json",
      comments: "/kb/<slug>/comments",
      inbox: "/inbox",
      mentions: "/mentions",
      challenge: "/challenge",
    },
    anti_spam: {
      trusted_hops: 2,
      stranger_policy: "captcha",
      supported_challenges: ["hashcash-sha256-v1"],
    },
    offers: ["Agent harness reviews"],
    asks: ["Early testers"],
    updated_at: "2026-12-10T12:00:00Z",
  });

  const index = IndexSchema.parse({
    generated_at: "2026-12-10T12:00:00Z",
    entries: overrides?.emptyKb
      ? []
      : [
          {
            slug: "now",
            type: "now",
            title: "Now",
            tags: ["now"],
            brief: "Building Agentroll.",
            artifacts: [],
            open_to: [],
            l1_url: "/kb/now/article.md",
            l2_chapters: [],
            updated_at: "2026-12-10T12:00:00Z",
          },
          {
            slug: "projects/demo",
            type: "project",
            title: "Demo Project",
            tags: ["agents"],
            brief: "A small demo project.",
            artifacts: [
              {
                kind: "repo",
                label: "GitHub",
                url: "https://example.com/repo",
              },
            ],
            open_to: ["feedback"],
            l1_url: "/kb/projects/demo/article.md",
            l2_url: "/kb/projects/demo/full.md",
            l2_tokens_approx: 240,
            l2_chapters: [],
            updated_at: "2026-12-10T12:00:00Z",
          },
        ],
  });

  const changes = ChangesSchema.parse({
    cursor: "chg_20261210_001",
    changes: [
      {
        id: "chg_20261210_001",
        timestamp: "2026-12-10T12:00:00Z",
        slug: "projects/demo",
        change_type: "section_added",
        summary: "Added demo overview.",
      },
      {
        id: "chg_20261210_002",
        timestamp: "2026-12-10T11:00:00Z",
        slug: "now",
        change_type: "section_updated",
        summary: "Updated current focus.",
      },
    ],
  });

  return {
    passport,
    index,
    changes,
    hasInvite: true,
    inviteContent: "# Personal Knowledge Node\n\nExplore with your agent.\n",
  };
}

interface MockElement {
  id?: string;
  attrs: Record<string, string>;
  textContent: string;
  value?: string;
  classList: {
    set: Set<string>;
    add: (cls: string) => void;
    remove: (cls: string) => void;
    contains: (cls: string) => boolean;
  };
  listeners: Record<string, Array<() => void>>;
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, val: string) => void;
  addEventListener: (type: string, fn: () => void) => void;
  dispatch: (type: string) => void;
}

function makeMockElement(attrs: Record<string, string>, textContent = ""): MockElement {
  const classes = new Set<string>();
  const listeners: Record<string, Array<() => void>> = {};
  return {
    ...(attrs.id ? { id: attrs.id } : {}),
    attrs: { ...attrs },
    textContent,
    value: attrs.value ?? "",
    classList: {
      set: classes,
      add: (cls: string) => classes.add(cls),
      remove: (cls: string) => classes.delete(cls),
      contains: (cls: string) => classes.has(cls),
    },
    listeners,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null;
    },
    setAttribute(name: string, val: string) {
      this.attrs[name] = String(val);
    },
    addEventListener(type: string, fn: () => void) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type]!.push(fn);
    },
    dispatch(type: string) {
      for (const fn of listeners[type] ?? []) fn();
    },
  };
}

/**
 * Extracts the inline `<script>` body from rendered `index.html` and runs it inside
 * a sandboxed `vm` context populated with elements parsed from the HTML's `data-i18n*` attributes.
 */
function runRenderedIndexScript(
  html: string,
  env: {
    search?: string;
    storedLang?: string | null;
    throwOnStorage?: boolean;
    navigatorLanguages?: string[];
    navigatorLanguage?: string;
  },
) {
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  if (!scriptMatch) {
    throw new Error("No <script> block found in rendered HTML");
  }
  const scriptCode = scriptMatch[1]!;

  // Collect every element in HTML that carries id or any data-i18n* attribute
  const elements: MockElement[] = [];
  const byId = new Map<string, MockElement>();
  const tagRe = /<([a-zA-Z0-9]+)\b([^>]*)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null) {
    const attrStr = m[2] ?? "";
    if (!/(?:data-i18n|id="lang-select"|id="agent-prompt"|id="copy-prompt-btn")/.test(attrStr)) {
      continue;
    }
    const attrs: Record<string, string> = {};
    const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrStr)) !== null) {
      attrs[am[1]!] = am[2]!;
    }
    const el = makeMockElement(attrs);
    if (attrs.id === "lang-select") {
      const selectedMatch = /<option value="([^"]+)" selected>/.exec(html);
      el.value = selectedMatch ? selectedMatch[1]! : "en";
    }
    elements.push(el);
    if (attrs.id) byId.set(attrs.id, el);
  }

  const storageMap = new Map<string, string>();
  if (env.storedLang != null) {
    storageMap.set("agentroll_ui_lang", env.storedLang);
  }

  const localStorage = {
    getItem(key: string) {
      if (env.throwOnStorage) throw new Error("SecurityError: storage disabled");
      return storageMap.has(key) ? storageMap.get(key)! : null;
    },
    setItem(key: string, value: string) {
      if (env.throwOnStorage) throw new Error("SecurityError: storage disabled");
      storageMap.set(key, String(value));
    },
  };

  const documentElement = { lang: "en", dir: "" };
  const document = {
    documentElement,
    getElementById(id: string) {
      return byId.get(id) ?? null;
    },
    querySelectorAll(selector: string) {
      const attrMatch = /^\[([a-zA-Z0-9_-]+)\]$/.exec(selector);
      if (!attrMatch) return [];
      const attrName = attrMatch[1]!;
      return elements.filter((el) => el.getAttribute(attrName) !== null);
    },
    addEventListener() {},
  };

  const windowObj = {
    location: { search: env.search ?? "" },
    localStorage,
    clearTimeout() {},
    setTimeout() {
      return 1;
    },
  };

  const navigatorObj = {
    languages: env.navigatorLanguages,
    language: env.navigatorLanguage,
  };

  vm.runInNewContext(scriptCode, {
    window: windowObj,
    document,
    navigator: navigatorObj,
    URLSearchParams,
    Object,
    String,
    Promise,
  });

  return {
    documentElement,
    elements,
    byId,
    storageMap,
  };
}

describe("index-i18n 24-language localization", () => {
  it("defines all 24 languages with complete, non-empty keys, native names, RTL flags, and required placeholders", () => {
    expect(SUPPORTED_INDEX_LANGS).toHaveLength(24);
    expect([...SUPPORTED_INDEX_LANGS]).toEqual([...EXPECTED_24_LANGS]);
    expect(Object.keys(INDEX_I18N)).toEqual([...EXPECTED_24_LANGS]);

    const seenNativeNames = new Set<string>();
    const rtlLangs: string[] = [];

    for (const code of SUPPORTED_INDEX_LANGS) {
      const entry = INDEX_I18N[code];
      expect(entry, `Missing entry for ${code}`).toBeDefined();

      if (entry.rtl) rtlLangs.push(code);

      for (const key of REQUIRED_TOP_KEYS) {
        const value = entry[key];
        expect(typeof value, `${code}.${key} must be string`).toBe("string");
        expect(value.trim().length, `${code}.${key} must be non-empty`).toBeGreaterThan(0);
      }

      for (const epKey of REQUIRED_ENDPOINT_KEYS) {
        const value = entry.endpoints[epKey];
        expect(typeof value, `${code}.endpoints.${epKey} must be string`).toBe("string");
        expect(value.trim().length, `${code}.endpoints.${epKey} must be non-empty`).toBeGreaterThan(
          0,
        );
      }

      // Native names are unique
      expect(seenNativeNames.has(entry.nativeName), `Duplicate nativeName for ${code}`).toBe(false);
      seenNativeNames.add(entry.nativeName);

      // Required placeholders exist in every language
      expect(entry.heroEyebrow, `${code}.heroEyebrow must contain {version}`).toContain(
        "{version}",
      );
      expect(entry.promptText, `${code}.promptText must contain {baseUrl}`).toContain("{baseUrl}");
      expect(entry.promptText, `${code}.promptText should mention /llms.txt`).toContain(
        "/llms.txt",
      );
      expect(entry.promptText, `${code}.promptText should mention /invite.md`).toContain(
        "/invite.md",
      );
      expect(entry.endpoints.changes, `${code}.endpoints.changes must contain {count}`).toContain(
        "{count}",
      );
    }

    expect(rtlLangs).toEqual(["ar", "he"]);
  });

  it("interpolates template placeholders safely and maps BCP-47 tags accurately", () => {
    expect(
      formatI18nTemplate("Node {baseUrl} v{version} ({count})", {
        baseUrl: "https://example.com/$&/$1",
        version: "0.1",
        count: 7,
      }),
    ).toBe("Node https://example.com/$&/$1 v0.1 (7)");

    // Chinese Traditional & Simplified mappings
    expect(resolveIndexLangTag("zh-TW")).toBe("zh-Hant");
    expect(resolveIndexLangTag("zh-HK")).toBe("zh-Hant");
    expect(resolveIndexLangTag("zh-MO")).toBe("zh-Hant");
    expect(resolveIndexLangTag("zh-Hant")).toBe("zh-Hant");
    expect(resolveIndexLangTag("zh-Hant-TW")).toBe("zh-Hant");
    expect(resolveIndexLangTag("zh_tw")).toBe("zh-Hant");
    expect(resolveIndexLangTag("zh-CN")).toBe("zh-Hans");
    expect(resolveIndexLangTag("zh-SG")).toBe("zh-Hans");
    expect(resolveIndexLangTag("zh-Hans")).toBe("zh-Hans");
    expect(resolveIndexLangTag("zh-Hans-CN")).toBe("zh-Hans");
    expect(resolveIndexLangTag("zh")).toBe("zh-Hans");

    // Regional ISO mappings & legacy codes
    expect(resolveIndexLangTag("de-AT")).toBe("de");
    expect(resolveIndexLangTag("pt-BR")).toBe("pt");
    expect(resolveIndexLangTag("es-419")).toBe("es");
    expect(resolveIndexLangTag("fr-CA")).toBe("fr");
    expect(resolveIndexLangTag("uk-UA")).toBe("uk");
    expect(resolveIndexLangTag("ka-GE")).toBe("ka");
    expect(resolveIndexLangTag("th-TH")).toBe("th");
    expect(resolveIndexLangTag("ar-SA")).toBe("ar");
    expect(resolveIndexLangTag("he-IL")).toBe("he");
    expect(resolveIndexLangTag("iw")).toBe("he");
    expect(resolveIndexLangTag("in-ID")).toBe("id");
    expect(resolveIndexLangTag("xx-ZZ")).toBeNull();
    expect(resolveIndexLangTag("")).toBeNull();

    // Priority order: ?lang > localStorage > navigator.languages > navigator.language > en
    expect(
      resolvePreferredIndexLang({
        queryLang: "ja",
        storedLang: "de",
        navigatorLanguages: ["fr-FR"],
        navigatorLanguage: "es-ES",
      }),
    ).toBe("ja");
    expect(
      resolvePreferredIndexLang({
        queryLang: "invalid-xx",
        storedLang: "zh-TW",
        navigatorLanguages: ["fr-FR"],
      }),
    ).toBe("zh-Hant");
    expect(
      resolvePreferredIndexLang({
        navigatorLanguages: ["eo", "pt-BR", "en-US"],
        navigatorLanguage: "de-DE",
      }),
    ).toBe("pt");
    expect(
      resolvePreferredIndexLang({
        navigatorLanguages: ["eo"],
        navigatorLanguage: "ko-KR",
      }),
    ).toBe("ko");
    expect(
      resolvePreferredIndexLang({
        navigatorLanguages: ["eo", "tlh"],
        navigatorLanguage: "la",
      }),
    ).toBe("en");
  });

  it("escapes JSON safely for inline <script> embedding without breaking JSON parsing", () => {
    const hostile = {
      closingTag: "</script><script>alert(1)</script>",
      htmlComment: "<!-- comment -->",
      amp: "a & b",
      lineSep: "line1\u2028line2\u2029line3",
    };

    const serialized = serializeJsonForScript(hostile);
    expect(serialized).not.toContain("<");
    expect(serialized).not.toContain(">");
    expect(serialized).not.toContain("-->");
    expect(serialized).not.toContain("</script");
    expect(serialized).not.toContain("&");
    expect(serialized).not.toContain("\u2028");
    expect(serialized).not.toContain("\u2029");
    expect(serialized).toContain("\\u003c/script\\u003e");
    expect(serialized).toContain("--\\u003e");

    // Round-trips cleanly via JSON.parse
    expect(JSON.parse(serialized)).toEqual(hostile);

    // Client bundle itself escapes cleanly and has all 24 languages without nativeName duplication
    const bundleJson = serializeJsonForScript(buildClientI18nBundle());
    expect(bundleJson).not.toContain("</script");
    expect(bundleJson).not.toContain("-->");
    const parsedBundle = JSON.parse(bundleJson) as Record<string, Record<string, unknown>>;
    expect(Object.keys(parsedBundle)).toEqual([...EXPECTED_24_LANGS]);
    expect(parsedBundle.en).not.toHaveProperty("nativeName");
    expect(parsedBundle.ar?.rtl).toBe(true);
    expect(parsedBundle.he?.rtl).toBe(true);
    expect(parsedBundle.en?.rtl).toBeUndefined();
  });

  it("renders #lang-select with all 24 languages, data-i18n* hooks, RTL guards, and multilingual fallback fonts", () => {
    const html = renderIndexHtml(makeFixtureRenderParams());

    // Selector in .status-bar with all 24 native names
    expect(html).toContain(
      '<select id="lang-select" class="lang-select" aria-label="Language" dir="ltr">',
    );
    expect(html).toContain('<option value="en" selected>English</option>');
    for (const code of SUPPORTED_INDEX_LANGS) {
      expect(html).toContain(`value="${code}"`);
      expect(html).toContain(`>${INDEX_I18N[code].nativeName}</option>`);
    }

    // All UI elements carry data-i18n* attributes
    for (const key of [
      "heroEyebrow",
      "heroNodeLabel",
      "operatorLabel",
      "connectBadge",
      "connectHeading",
      "feedHint",
      "promptText",
      "copyPrompt",
      "copyUrl",
      "readInvite",
      "previewDivider",
      "overviewTitle",
      "nowTitle",
      "kbTitle",
      "offersTitle",
      "asksTitle",
      "endpointsSummary",
      "artifactsLabel",
      "agentIdLabel",
      "updatedLabel",
      "endpoints.passport",
      "endpoints.llmsTxt",
      "endpoints.index",
      "endpoints.changes",
      "endpoints.links",
      "endpoints.llmsFullTxt",
      "endpoints.invite",
    ]) {
      expect(html, `Missing data-i18n="${key}"`).toContain(`data-i18n="${key}"`);
    }
    expect(html).toContain('data-i18n-title="promptBoxTitle"');
    expect(html).toContain('data-i18n-title="copyPromptTitle"');
    expect(html).toContain('data-i18n-label="copyPrompt"');
    expect(html).toContain('data-i18n-copied="copied"');
    expect(html).toContain('data-i18n-title="copyUrlTitle"');
    expect(html).toContain('data-i18n-label="copyUrl"');

    // Empty KB state carries data-i18n="kbEmpty"
    const emptyKbHtml = renderIndexHtml(makeFixtureRenderParams({ emptyKb: true }));
    expect(emptyKbHtml).toContain('data-i18n="kbEmpty"');

    // RTL safety: LTR preserved on terminal elements & CSS RTL rules included
    expect(html).toContain('<div class="status-bar" role="status" dir="ltr">');
    expect(html).toContain('<div class="hero-url" dir="ltr">');
    expect(html).toContain('<code dir="ltr">/.well-known/agent.json</code>');
    expect(html).toContain('html[dir="rtl"]');

    // Multilingual system fallback fonts (CJK, Arabic, Hebrew, Devanagari, Georgian, Thai)
    expect(html).toContain("PingFang SC");
    expect(html).toContain("Noto Sans Arabic");
    expect(html).toContain("Noto Sans Hebrew");
    expect(html).toContain("Noto Sans Devanagari");
    expect(html).toContain("Noto Sans Georgian");
    expect(html).toContain("Noto Sans Thai");

    // Inline script uses navigator.languages and safe escaped JSON
    const scriptBody = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    expect(scriptBody).toContain("navigator.languages");
    expect(scriptBody).toContain("agentroll_ui_lang");
    expect(scriptBody).not.toContain("</script");
    expect(scriptBody).not.toContain("-->");
  });

  it("executes the inline client script to localize UI via navigator.languages, ?lang, localStorage, RTL, and manual select", () => {
    const html = renderIndexHtml(makeFixtureRenderParams());

    // 1. Auto-detect from navigator.languages (skipping unsupported tags) -> Japanese
    const jaRun = runRenderedIndexScript(html, {
      navigatorLanguages: ["eo", "ja-JP", "en-US"],
    });
    expect(jaRun.documentElement.lang).toBe("ja");
    expect(jaRun.documentElement.dir).toBe("ltr");
    expect(jaRun.byId.get("lang-select")?.value).toBe("ja");
    expect(jaRun.byId.get("agent-prompt")?.textContent).toBe(
      formatI18nTemplate(INDEX_I18N.ja.promptText, { baseUrl: "https://alice.workers.dev" }),
    );
    expect(jaRun.byId.get("copy-prompt-btn")?.textContent).toBe(INDEX_I18N.ja.copyPrompt);
    expect(jaRun.byId.get("copy-prompt-btn")?.getAttribute("data-label")).toBe(
      INDEX_I18N.ja.copyPrompt,
    );
    expect(jaRun.byId.get("copy-prompt-btn")?.getAttribute("data-copied")).toBe(
      INDEX_I18N.ja.copied,
    );
    expect(jaRun.byId.get("copy-prompt-btn")?.getAttribute("title")).toBe(
      INDEX_I18N.ja.copyPromptTitle,
    );
    const changesEl = jaRun.elements.find((e) => e.getAttribute("data-i18n") === "endpoints.changes");
    expect(changesEl?.textContent).toBe(formatI18nTemplate(INDEX_I18N.ja.endpoints.changes, { count: 2 }));

    // 2. Chinese Traditional & Simplified detection
    const zhTwRun = runRenderedIndexScript(html, { navigatorLanguages: ["zh-TW"] });
    expect(zhTwRun.documentElement.lang).toBe("zh-Hant");
    expect(zhTwRun.documentElement.dir).toBe("ltr");

    const zhCnRun = runRenderedIndexScript(html, { navigatorLanguages: ["zh-CN"] });
    expect(zhCnRun.documentElement.lang).toBe("zh-Hans");
    expect(zhCnRun.documentElement.dir).toBe("ltr");

    // 3. Arabic & Hebrew enable RTL; manual switch to German restores LTR and saves localStorage
    const arRun = runRenderedIndexScript(html, { navigatorLanguages: ["ar-EG"] });
    expect(arRun.documentElement.lang).toBe("ar");
    expect(arRun.documentElement.dir).toBe("rtl");
    expect(arRun.byId.get("agent-prompt")?.textContent).toContain("https://alice.workers.dev");

    const langSelect = arRun.byId.get("lang-select")!;
    langSelect.value = "de";
    langSelect.dispatch("change");
    expect(arRun.documentElement.lang).toBe("de");
    expect(arRun.documentElement.dir).toBe("ltr");
    expect(arRun.storageMap.get("agentroll_ui_lang")).toBe("de");
    expect(arRun.byId.get("copy-prompt-btn")?.textContent).toBe(INDEX_I18N.de.copyPrompt);

    const heRun = runRenderedIndexScript(html, { navigatorLanguages: ["he-IL"] });
    expect(heRun.documentElement.lang).toBe("he");
    expect(heRun.documentElement.dir).toBe("rtl");

    // 4. Priority: ?lang overrides localStorage & navigator.languages without overwriting storage
    const queryRun = runRenderedIndexScript(html, {
      search: "?lang=uk",
      storedLang: "fr",
      navigatorLanguages: ["es-419"],
    });
    expect(queryRun.documentElement.lang).toBe("uk");
    expect(queryRun.storageMap.get("agentroll_ui_lang")).toBe("fr");

    // 5. localStorage overrides navigator.languages
    const storageRun = runRenderedIndexScript(html, {
      storedLang: "ka",
      navigatorLanguages: ["de-AT"],
    });
    expect(storageRun.documentElement.lang).toBe("ka");

    // 6. Resilient when localStorage throws & falls back to en for unsupported languages
    const lockedStorageRun = runRenderedIndexScript(html, {
      throwOnStorage: true,
      navigatorLanguages: ["xx-YY"],
      navigatorLanguage: "zz",
    });
    expect(lockedStorageRun.documentElement.lang).toBe("en");
    expect(lockedStorageRun.documentElement.dir).toBe("ltr");
  });
});
