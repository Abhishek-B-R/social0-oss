import { describe, expect, it } from "vitest";
import { insertSnippet } from "./snippet-insert";

describe("insertSnippet", () => {
  it("fills an empty caption as-is", () => {
    expect(insertSnippet("", "#a #b", 0, 0)).toEqual({ text: "#a #b", cursor: 5 });
  });

  it("starts a new paragraph when appended after text", () => {
    const text = "Big news";
    expect(insertSnippet(text, "#launch", text.length, text.length)).toEqual({
      text: "Big news\n\n#launch",
      cursor: 17,
    });
  });

  it("adds a space when inserted mid-line, and none after whitespace", () => {
    expect(insertSnippet("Hello world", "there", 5, 5)).toEqual({ text: "Hello there world", cursor: 11 });
    expect(insertSnippet("Hello ", "there", 6, 6)).toEqual({ text: "Hello there", cursor: 11 });
  });

  it("replaces a selection", () => {
    expect(insertSnippet("Hi NAME!", "Sam", 3, 7)).toEqual({ text: "Hi Sam!", cursor: 6 });
  });

  it("clamps out-of-range cursors to the end", () => {
    expect(insertSnippet("Hi", "#x", 99, 99)).toEqual({ text: "Hi\n\n#x", cursor: 6 });
  });
});
