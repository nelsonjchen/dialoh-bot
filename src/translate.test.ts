import { describe, expect, it } from "vitest";
import {
  filterTranslations,
  findTurn,
  formatTranslations,
  getSystemPrompt,
  parseTranslationResult,
  splitText,
  toTelegramMessages,
} from "./translate";

const jp = "なるほど、ありがとうございます！走行時に確認してみます。";

describe("findTurn", () => {
  const history = [
    { role: "user", content: "ok", name: "Rin" },
    { role: "assistant", content: "va bene" },
    { role: "user", content: "ok", name: "Nelson" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "ok", name: "Rin" },
  ];

  it("finds the latest matching message from the same person", () => {
    expect(findTurn(history, "ok", "Rin")).toBe(4);
    expect(findTurn(history, "ok", "Nelson")).toBe(2);
  });

  it("ignores translations and unknown messages", () => {
    expect(findTurn(history, "va bene", undefined)).toBe(-1);
    expect(findTurn([], "ok", "Rin")).toBe(-1);
  });
});

describe("filterTranslations", () => {
  it("drops a translation labelled with the source language", () => {
    const out = filterTranslations(jp, {
      source_language: "Japanese",
      translations: [
        { language: "japanese", text: "なるほど、ありがとうございます!" },
        { language: "Italian", text: "Capisco, grazie!" },
      ],
    });
    expect(out.map((t) => t.language)).toEqual(["Italian"]);
  });

  it("drops a verbatim echo even when mislabelled", () => {
    const out = filterTranslations(jp, {
      source_language: "Japanese",
      translations: [
        { language: "English", text: ` ${jp} ` },
        { language: "Italian", text: "Capisco, grazie!" },
      ],
    });
    expect(out.map((t) => t.language)).toEqual(["Italian"]);
  });

  it("drops empty and duplicate-language entries", () => {
    const out = filterTranslations("hello", {
      source_language: "English",
      translations: [
        { language: "Italian", text: "Ciao" },
        { language: "italian", text: "Salve" },
        { language: "Japanese", text: "  " },
      ],
    });
    expect(out).toEqual([{ language: "Italian", text: "Ciao" }]);
  });
});

describe("formatTranslations", () => {
  it("separates multiple translations with a rule", () => {
    expect(
      formatTranslations([
        { language: "Italian", text: "Ciao " },
        { language: "English", text: "Hi" },
      ]),
    ).toBe("Ciao\n\n---\n\nHi");
  });
});

describe("parseTranslationResult", () => {
  it("rejects malformed output", () => {
    expect(() => parseTranslationResult('{"translations":"x"}')).toThrow();
    expect(() => parseTranslationResult("not json")).toThrow();
  });
});

describe("getSystemPrompt", () => {
  it("is stable for the same inputs (cache-friendly prefix)", () => {
    expect(getSystemPrompt("A, B")).toBe(getSystemPrompt("A, B"));
    expect(getSystemPrompt("A, B", "sum")).toContain("sum");
  });
});

describe("toTelegramMessages", () => {
  const limit = 100;

  it("keeps short replies as one message with separators", () => {
    expect(
      toTelegramMessages(
        [
          { language: "Italian", text: "Ciao" },
          { language: "English", text: "Hi" },
        ],
        limit,
      ),
    ).toEqual(["Ciao\n\n---\n\nHi"]);
  });

  it("splits long replies so no message exceeds the limit and nothing is lost", () => {
    const para = "Sentence one is here. Sentence two follows it. ";
    const long = Array(10).fill(para).join("\n\n");
    const msgs = toTelegramMessages(
      [
        { language: "Italian", text: long },
        { language: "English", text: long },
      ],
      limit,
    );
    expect(msgs.length).toBeGreaterThan(2);
    for (const m of msgs) expect(m.length).toBeLessThanOrEqual(limit);
    const words = (s: string) => s.replace(/---/g, "").split(/\s+/).filter(Boolean);
    expect(words(msgs.join(" "))).toEqual(words(long + " " + long));
  });
});

describe("splitText", () => {
  it("hard-cuts text without spaces and never splits an emoji", () => {
    const text = "😀".repeat(80); // 160 UTF-16 units
    const chunks = splitText(text, 101);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(101);
      expect(c).not.toMatch(/[\uD800-\uDBFF]$/);
    }
    expect(chunks.join("")).toBe(text);
  });

  it("prefers Japanese sentence boundaries", () => {
    const text = "あいうえお。".repeat(30);
    const chunks = splitText(text, 50);
    for (const c of chunks) expect(c.endsWith("。")).toBe(true);
  });
});
