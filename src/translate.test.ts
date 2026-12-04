import { describe, expect, it } from "vitest";
import {
  filterTranslations,
  formatTranslations,
  getSystemPrompt,
  parseTranslationResult,
} from "./translate";

const jp = "なるほど、ありがとうございます！走行時に確認してみます。";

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
