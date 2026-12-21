import { describe, expect, it } from "vitest";

import {
  findLinks,
  isAllowedUrl,
  linkify,
  wrapOsc8,
  type LinkifySegment,
} from "../../src/tui/linkify.js";

const ESC = "\u001B";
const ST = `${ESC}\\`;

const links = (segments: readonly LinkifySegment[]) =>
  segments.filter((segment) => segment.kind === "link");

describe("linkify bare URLs", () => {
  it("splits plain text around a bare http(s) URL", () => {
    expect(linkify("see https://example.com/docs for details")).toEqual([
      { kind: "text", text: "see " },
      { kind: "link", text: "https://example.com/docs", url: "https://example.com/docs", source: "url" },
      { kind: "text", text: " for details" },
    ]);
  });

  it("handles URLs at the start and at the end", () => {
    expect(linkify("https://example.com")).toEqual([
      { kind: "link", text: "https://example.com", url: "https://example.com", source: "url" },
    ]);
    expect(linkify("go http://example.com")).toEqual([
      { kind: "text", text: "go " },
      { kind: "link", text: "http://example.com", url: "http://example.com", source: "url" },
    ]);
  });

  it("keeps plain text without links as one segment and empty text as none", () => {
    expect(linkify("no links here")).toEqual([{ kind: "text", text: "no links here" }]);
    expect(linkify("")).toEqual([]);
    expect(findLinks("no links here")).toEqual([]);
  });

  it("finds multiple and adjacent links in order", () => {
    const segments = linkify("https://a.test https://b.test\nhttps://c.test");
    expect(segments).toEqual([
      { kind: "link", text: "https://a.test", url: "https://a.test", source: "url" },
      { kind: "text", text: " " },
      { kind: "link", text: "https://b.test", url: "https://b.test", source: "url" },
      { kind: "text", text: "\n" },
      { kind: "link", text: "https://c.test", url: "https://c.test", source: "url" },
    ]);
  });

  it("reports source offsets that slice the original text", () => {
    const text = "before https://example.com/a after";
    const [match] = findLinks(text);
    expect(match).toMatchObject({
      start: 7,
      end: 7 + "https://example.com/a".length,
      text: "https://example.com/a",
      url: "https://example.com/a",
      source: "url",
    });
    expect(text.slice(match!.start, match!.end)).toBe("https://example.com/a");
  });
});

describe("linkify markdown links", () => {
  it("keeps the display label and uses the target as url", () => {
    const segments = linkify("read [the docs](https://example.com/docs) now");
    expect(segments).toEqual([
      { kind: "text", text: "read " },
      { kind: "link", text: "the docs", url: "https://example.com/docs", source: "markdown" },
      { kind: "text", text: " now" },
    ]);
    expect(segments.map((segment) => segment.text).join("")).toBe("read the docs now");
  });

  it("supports adjacent markdown links and mixed bare links", () => {
    expect(linkify("[a](https://a.test)[b](https://b.test)").map((segment) => segment.kind)).toEqual([
      "link",
      "link",
    ]);
    expect(linkify("[a](https://a.test) and https://b.test")).toEqual([
      { kind: "link", text: "a", url: "https://a.test", source: "markdown" },
      { kind: "text", text: " and " },
      { kind: "link", text: "https://b.test", url: "https://b.test", source: "url" },
    ]);
  });

  it("handles balanced parentheses and angle-bracket destinations", () => {
    expect(linkify("[wiki](https://en.wikipedia.org/wiki/Link_(film))")).toEqual([
      {
        kind: "link",
        text: "wiki",
        url: "https://en.wikipedia.org/wiki/Link_(film)",
        source: "markdown",
      },
    ]);
    expect(linkify("[docs](<https://example.com/a>)")).toEqual([
      { kind: "link", text: "docs", url: "https://example.com/a", source: "markdown" },
    ]);
  });

  it("accepts case-insensitive http(s) schemes", () => {
    expect(linkify("[docs](HTTPS://Example.com/Path)")).toEqual([
      { kind: "link", text: "docs", url: "HTTPS://Example.com/Path", source: "markdown" },
    ]);
  });

  it("leaves malformed markdown as plain text", () => {
    expect(linkify("[label](not a url)")).toEqual([{ kind: "text", text: "[label](not a url)" }]);
    expect(linkify("[label]()")).toEqual([{ kind: "text", text: "[label]()" }]);
    expect(linkify("[label")).toEqual([{ kind: "text", text: "[label" }]);
  });
});

describe("linkify boundaries and punctuation", () => {
  it("strips trailing sentence punctuation and quotes", () => {
    expect(linkify("see https://example.com.")).toEqual([
      { kind: "text", text: "see " },
      { kind: "link", text: "https://example.com", url: "https://example.com", source: "url" },
      { kind: "text", text: "." },
    ]);
    expect(linkify("(https://example.com/a?b=1&c=2), next")).toEqual([
      { kind: "text", text: "(" },
      {
        kind: "link",
        text: "https://example.com/a?b=1&c=2",
        url: "https://example.com/a?b=1&c=2",
        source: "url",
      },
      { kind: "text", text: "), next" },
    ]);
    expect(linkify('"https://example.com/a!"')).toEqual([
      { kind: "text", text: '"' },
      { kind: "link", text: "https://example.com/a", url: "https://example.com/a", source: "url" },
      { kind: "text", text: '!"' },
    ]);
  });

  it("keeps balanced closing parentheses that belong to the URL", () => {
    expect(linkify("(https://en.wikipedia.org/wiki/Link_(film))")).toEqual([
      { kind: "text", text: "(" },
      {
        kind: "link",
        text: "https://en.wikipedia.org/wiki/Link_(film)",
        url: "https://en.wikipedia.org/wiki/Link_(film)",
        source: "url",
      },
      { kind: "text", text: ")" },
    ]);
  });

  it("strips wrapping brackets and emphasis markers", () => {
    expect(linkify("<https://example.com>")).toEqual([
      { kind: "text", text: "<" },
      { kind: "link", text: "https://example.com", url: "https://example.com", source: "url" },
      { kind: "text", text: ">" },
    ]);
    expect(linkify("[https://example.com]")).toEqual([
      { kind: "text", text: "[" },
      { kind: "link", text: "https://example.com", url: "https://example.com", source: "url" },
      { kind: "text", text: "]" },
    ]);
    expect(linkify("*https://example.com*")).toEqual([
      { kind: "text", text: "*" },
      { kind: "link", text: "https://example.com", url: "https://example.com", source: "url" },
      { kind: "text", text: "*" },
    ]);
  });

  it("does not match URLs glued to a preceding word or scheme", () => {
    expect(findLinks("xhttps://example.com")).toEqual([]);
    expect(findLinks("javascript:https://example.com")).toEqual([]);
  });
});

describe("linkify URL safety", () => {
  it("only accepts http and https schemes", () => {
    expect(findLinks("javascript:alert(1)")).toEqual([]);
    expect(findLinks("file:///etc/passwd")).toEqual([]);
    expect(findLinks("ftp://example.com/file")).toEqual([]);
    expect(findLinks("mailto:user@example.com")).toEqual([]);
    expect(findLinks("[x](javascript:alert(1))")).toEqual([]);
    expect(findLinks("[x](file:///etc/passwd)")).toEqual([]);
    expect(findLinks("[x](ftp://example.com)")).toEqual([]);
    expect(linkify("click [x](javascript:alert(1))")).toEqual([
      { kind: "text", text: "click [x](javascript:alert(1))" },
    ]);
  });

  it("rejects markdown targets containing control characters", () => {
    for (const url of [
      "https://example.com\u0007",
      "https://example.com\u001B",
      "https://example.com\u009C",
      "https://example.com\u001B]8;;https://evil.test",
    ]) {
      expect(findLinks(`[x](${url})`)).toEqual([]);
      expect(linkify(`[x](${url})`)).toEqual([{ kind: "text", text: `[x](${url})` }]);
    }
  });

  it("rejects markdown labels containing control characters", () => {
    expect(findLinks("[a\u0007b](https://example.com)")).toEqual([]);
    expect(linkify("[a\u0007b](https://example.com)")).toEqual([
      { kind: "text", text: "[a\u0007b](https://example.com)" },
    ]);
  });

  it("stops bare URLs at control characters instead of absorbing them", () => {
    const segments = linkify("see https://example.com\u0007 next");
    expect(links(segments)).toEqual([
      { kind: "link", text: "https://example.com", url: "https://example.com", source: "url" },
    ]);
  });

  it("never emits link URLs containing control characters or whitespace", () => {
    const text = "https://example.com\u0007 https://example.com\u001B https://example.com\u009C";
    const segments = linkify(text);
    for (const segment of links(segments)) {
      expect(isAllowedUrl(segment.url)).toBe(true);
      expect(/[\u0000-\u001F\u007F-\u009F]/.test(segment.url)).toBe(false);
    }
  });

  it("ignores bare URLs without a host", () => {
    expect(findLinks("https://")).toEqual([]);
    expect(findLinks("http:///path")).toEqual([]);
    expect(isAllowedUrl("https://?q=1")).toBe(false);
    expect(isAllowedUrl("https://#hash")).toBe(false);
  });
});

describe("isAllowedUrl", () => {
  it("accepts http and https URLs with hosts", () => {
    expect(isAllowedUrl("http://example.com")).toBe(true);
    expect(isAllowedUrl("https://example.com/a?b=1#c")).toBe(true);
    expect(isAllowedUrl("HTTPS://Example.com")).toBe(true);
  });

  it("rejects other schemes, whitespace and control characters", () => {
    expect(isAllowedUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedUrl("data:text/html,hi")).toBe(false);
    expect(isAllowedUrl("https://example.com/a b")).toBe(false);
    expect(isAllowedUrl("https://example.com\n")).toBe(false);
    expect(isAllowedUrl("https://example.com\u0007")).toBe(false);
    expect(isAllowedUrl("https://example.com\u001B]8;;x")).toBe(false);
    expect(isAllowedUrl("https://example.com\u009C")).toBe(false);
    expect(isAllowedUrl("https://example.com\u009B31m")).toBe(false);
    expect(isAllowedUrl("https://")).toBe(false);
  });
});

describe("wrapOsc8", () => {
  it("wraps safe links with OSC 8 and the ST terminator", () => {
    expect(wrapOsc8("https://example.com", "example")).toBe(
      `${ESC}]8;;https://example.com${ST}example${ESC}]8;;${ST}`,
    );
    expect(wrapOsc8("http://example.com/a", "a link")).toBe(
      `${ESC}]8;;http://example.com/a${ST}a link${ESC}]8;;${ST}`,
    );
  });

  it("falls back to plain text for disallowed URLs", () => {
    for (const url of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "https://example.com\u0007tail",
      "https://example.com\u001B]8;;evil",
      "https://example.com\u009C",
      "https://example.com\u009B2J",
      "https://example.com\nnext",
    ]) {
      expect(wrapOsc8(url, "label")).toBe("label");
    }
  });

  it("falls back to plain text when the label carries control characters", () => {
    expect(wrapOsc8("https://example.com", "a\u0007b")).toBe("a\u0007b");
    expect(wrapOsc8("https://example.com", "a\u001Bb")).toBe("a\u001Bb");
    expect(wrapOsc8("https://example.com", "a\u009Cb")).toBe("a\u009Cb");
  });

  it("can wrap every link segment produced by linkify", () => {
    const segments = linkify("see [docs](https://example.com/docs) or https://a.test");
    const rendered = segments
      .map((segment) => (segment.kind === "link" ? wrapOsc8(segment.url, segment.text) : segment.text))
      .join("");
    expect(rendered).toContain(`${ESC}]8;;https://example.com/docs${ST}docs${ESC}]8;;${ST}`);
    expect(rendered).toContain(`${ESC}]8;;https://a.test${ST}https://a.test${ESC}]8;;${ST}`);
  });
});
