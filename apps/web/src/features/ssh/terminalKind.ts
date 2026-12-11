import type { TerminalPanelParams } from "./TerminalPanel";

/** Name shown for the session kind, e.g. "SSH" or "Telnet". */
export function terminalKind(params: Pick<TerminalPanelParams, "engine" | "protocol">): string {
  if (params.engine !== "pitika") return "SSH";
  return params.protocol === "telnet" || params.protocol === undefined
    ? "Telnet"
    : params.protocol.toUpperCase();
}
