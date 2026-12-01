import type { PluginTheme } from "@getpaseo/plugin";
import { isDarkTheme } from "@astrosheep/paseo-ui/theme";

const LIGHT_PAPER = {
  background: "#faf7f0",
  edge: "#e2d9c8",
  ink: "#26221b",
  inkMuted: "#827866",
  added: "#2b6e3c",
  removed: "#ad3e34",
  crumpled: "#efeae0",
  tape: "rgba(224, 206, 148, 0.62)",
  tapeEdge: "rgba(165, 145, 86, 0.16)",
};

export type PaperPalette = typeof LIGHT_PAPER;

const DARK_PAPER: PaperPalette = {
  // Manila tape, not orange-brown: hue held near 50°, never the 30–40° brown that reads red.
  background: "#26231d",
  edge: "#463f31",
  ink: "#ece5d5",
  inkMuted: "#a89e86",
  added: "#8cbf98",
  removed: "#dc8f80",
  crumpled: "#1e1b16",
  tape: "rgba(182, 160, 104, 0.38)",
  tapeEdge: "rgba(218, 195, 134, 0.16)",
};

export function paperPalette(theme: PluginTheme): PaperPalette {
  // The SDK exposes colors, not appearance. Use the host theme, never the OS color scheme.
  return isDarkTheme(theme) ? DARK_PAPER : LIGHT_PAPER;
}
