import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { COLLAPSED_PREVIEW_MAX_CHARS, collapsedPeek, outputPreview, type NotesOp } from "../shared/notes-op.ts";
import { NoteInline, NoteMarkdown } from "./markdown.tsx";
import { PaperCard } from "./paper-card.tsx";
import { paperPalette, type PaperPalette } from "./paper-palette.ts";
import { hairlineWidth, hitSlop, typography, type Typography } from "@astrosheep/paseo-ui/theme";

const OP_LABEL: Record<NotesOp["op"], string> = { read: "read", write: "wrote", update: "edited" };
const OP_LABEL_RUNNING: Record<NotesOp["op"], string> = { read: "reading", write: "writing", update: "editing" };

function DiffBody({ diff, paper, style }: { diff: string; paper: PaperPalette; style: Typography["code"] }) {
  const runs: { color: string; lines: string[] }[] = [];
  for (const line of diff.split("\n")) {
    const color = line.startsWith("+") ? paper.added : line.startsWith("-") ? paper.removed : paper.inkMuted;
    const last = runs[runs.length - 1];
    if (last?.color === color) last.lines.push(line);
    else runs.push({ color, lines: [line] });
  }
  return (
    <Text selectable style={style}>
      {runs.map((run, index) => <Text key={index} style={{ color: run.color }}>{index > 0 ? "\n" : ""}{run.lines.join("\n")}</Text>)}
    </Text>
  );
}

export function NotesOpCard({ item, layout, theme }: PluginTimelineItemProps<NotesOp>) {
  const [expanded, setExpanded] = useState(false);
  const paper = paperPalette(theme);
  const type = useMemo(() => typography(theme, layout.platform), [theme, layout.platform]);
  const data = item.data;
  const title = data.crumpled
    ? "crumpled"
    : data.renamedFrom !== undefined
      ? (data.diff !== undefined ? "renamed · edited" : "renamed")
      : (data.status === "running" ? OP_LABEL_RUNNING[data.op] : OP_LABEL[data.op]);
  const addressLabel = data.renamedFrom !== undefined ? `${data.renamedFrom} → ${data.address}` : data.address;
  const hasBody = Boolean(data.text || data.preview || data.diff);
  // Collapsed: one glance at what happened. Updates show the new body sentence; reads/writes show the first line.
  const peek = expanded ? undefined : collapsedPeek(data);
  return (
    <PaperCard paper={paper} compact={layout.compact} crumpled={data.crumpled}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${expanded ? "收起" : "展开"} ${addressLabel}`}
        aria-expanded={expanded}
        hitSlop={hasBody ? hitSlop : undefined}
        onPress={hasBody ? () => setExpanded(value => !value) : undefined}
        disabled={!hasBody}
        style={({ pressed }) => ({ gap: 4, opacity: pressed && hasBody ? 0.7 : 1 })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8, flex: 1, minWidth: 0 }}>
            <Text style={{ ...type.sm, color: paper.inkMuted, flexShrink: 0 }}>
              {title}{data.status === "running" ? " …" : ""}
            </Text>
            <Text numberOfLines={1} style={{ ...type.base, color: data.crumpled ? paper.inkMuted : paper.ink, flex: 1, minWidth: 0, textDecorationLine: data.crumpled ? "line-through" : "none" }}>
              {addressLabel}
            </Text>
          </View>
          {hasBody && <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={12} color={paper.inkMuted} />}
        </View>
        {peek !== undefined && (
          <NoteInline
            text={`${peek.isAdded ? "+ " : ""}${outputPreview(peek.text, COLLAPSED_PREVIEW_MAX_CHARS).replace(/\s+/g, " ")}`}
            paper={paper}
            type={type}
            color={peek.isAdded ? paper.added : paper.ink}
            numberOfLines={2}
          />
        )}
        {data.error !== undefined && <Text selectable style={{ ...type.sm, color: paper.removed }}>{data.error}</Text>}
      </Pressable>
      {expanded && hasBody && (
        <ScrollView style={{ maxHeight: layout.compact ? 280 : 400, marginTop: 2, borderTopWidth: hairlineWidth, borderTopColor: paper.edge }} contentContainerStyle={{ gap: 5, paddingTop: 8 }} nestedScrollEnabled>
          {data.text !== undefined && <NoteMarkdown text={outputPreview(data.text)} paper={paper} type={type} />}
          {data.preview !== undefined && <NoteMarkdown text={outputPreview(data.preview)} paper={paper} type={type} />}
          {data.diff !== undefined && <DiffBody diff={outputPreview(data.diff)} paper={paper} style={type.code} />}
          {data.renamedFrom !== undefined && <Text style={{ ...type.sm, color: paper.inkMuted }}>renamed from {data.renamedFrom}</Text>}
        </ScrollView>
      )}
    </PaperCard>
  );
}
