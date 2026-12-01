import { useMemo } from "react";
import {
  MarkdownBlock,
  MarkdownInline,
  type MarkdownStyles,
  type MarkdownTokens,
} from "@astrosheep/paseo-ui/markdown";
import { hairlineWidth, type Typography } from "@astrosheep/paseo-ui/theme";
import type { PaperPalette } from "./paper-palette.ts";

/**
 * Omit `strong`, `em`, and `code` colors so inline Markdown runs inherit their parent
 * text color (e.g. green `paper.added` inside `NoteInline` diff previews).
 */
function paperTokens(paper: PaperPalette): MarkdownTokens {
  return {
    text: paper.ink,
    muted: paper.inkMuted,
    heading: paper.ink,
    link: paper.added,
    inlineCodeBg: `${paper.ink}10`,
    codeBg: paper.crumpled,
    border: paper.edge,
    quoteBg: "transparent",
    quoteBorder: paper.edge,
    tableHeadBg: paper.crumpled,
  };
}

function paperOverrides(paper: PaperPalette): Partial<MarkdownStyles> {
  const hairline = { borderWidth: hairlineWidth, borderColor: paper.edge };
  return {
    quote: { borderLeftWidth: 2, borderLeftColor: paper.edge, paddingLeft: 10, gap: 4 },
    codeBlock: { ...hairline, backgroundColor: paper.crumpled, borderRadius: 4 },
    codeContent: { paddingVertical: 6, paddingHorizontal: 8 },
    separator: { height: hairlineWidth, backgroundColor: paper.edge, marginVertical: 2 },
    table: { ...hairline, borderRadius: 4, overflow: "hidden" },
    tableRow: { flexDirection: "row", borderTopWidth: hairlineWidth, borderTopColor: paper.edge },
  };
}

export function NoteInline({ text, paper, type, color, numberOfLines }: {
  text: string;
  paper: PaperPalette;
  type: Typography;
  color?: string;
  numberOfLines?: number;
}) {
  const tokens = useMemo(() => paperTokens(paper), [paper]);
  const overrides = useMemo(() => paperOverrides(paper), [paper]);
  return (
    <MarkdownInline
      text={text}
      tokens={tokens}
      type={type}
      color={color ?? paper.ink}
      numberOfLines={numberOfLines}
      overrides={overrides}
    />
  );
}

export function NoteMarkdown({ text, paper, type, muted = false }: { text: string; paper: PaperPalette; type: Typography; muted?: boolean }) {
  const tokens = useMemo(() => paperTokens(paper), [paper]);
  const overrides = useMemo(() => paperOverrides(paper), [paper]);
  return (
    <MarkdownBlock
      text={text}
      tokens={tokens}
      type={type}
      overrides={overrides}
      textStyle={muted ? { color: paper.inkMuted } : undefined}
    />
  );
}
