import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { typography } from "@astrosheep/paseo-ui/theme";
import { paperPalette } from "../client/paper-palette.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native") {
      return { shortCircuit: true, url: "notesoup-test:react-native" };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "notesoup-test:react-native") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
export const Linking = { openURL: () => Promise.resolve() };
export const Text = "Text";
export const View = "View";
export const ScrollView = "ScrollView";
export const StyleSheet = { hairlineWidth: 0.5 };
`,
      };
    }
    return nextLoad(url, context);
  },
});

const { createMarkdownStyles, renderBlocks, renderInlines } = await import("@astrosheep/paseo-ui/markdown");
const { Lexer, lexer } = await import("marked");

const lightTheme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#fafafa",
    surface2: "#f4f4f5",
    border: "#e4e4e7",
    foreground: "#1a1a1e",
    foregroundMuted: "#71717a",
    accent: "#20744A",
    accentForeground: "#ffffff",
    statusSuccess: "#3e704a",
    statusWarning: "#7b5d39",
    statusDanger: "#9d433b",
  },
};

function textOf(node: unknown): string {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node == null) return "";
  if (typeof node === "object") return textOf((node as { props?: { children?: unknown } }).props?.children);
  return String(node);
}

test("notesoup paper palette maps cleanly into @astrosheep/paseo-ui/markdown", () => {
  const paper = paperPalette(lightTheme);
  const type = typography(lightTheme, "ios");
  const styles = createMarkdownStyles(
    {
      text: paper.ink,
      muted: paper.inkMuted,
      heading: paper.ink,
      strong: paper.ink,
      em: paper.ink,
      link: paper.added,
      code: paper.ink,
      inlineCodeBg: `${paper.ink}10`,
      codeBg: paper.crumpled,
      border: paper.edge,
      quoteBg: "transparent",
      quoteBorder: paper.edge,
      tableHeadBg: paper.crumpled,
    },
    type,
  );
  assert.equal("borderRadius" in styles.inlineCode, false);
  assert.equal(textOf(renderBlocks(lexer("**bold** &mdash; `code`"), styles, "ns")), "bold — code");
  assert.equal(textOf(renderInlines(Lexer.lexInline("*italic* &amp; `x`"), styles, "in")), "italic & x");
});
