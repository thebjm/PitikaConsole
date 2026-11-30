import type { VulnScan } from "@pitikaconsole/shared";

/** How many target labels a summary shows before "+N more". */
const SHOWN_TARGETS = 2;

/** "192.168.77.10, 192.168.77.11 +23 more" — short enough for a table cell or tab title. */
export function targetsSummary(targets: Pick<VulnScan, "targets">["targets"]): string {
  const labels = targets.map((t) => t.label);
  if (labels.length <= SHOWN_TARGETS) return labels.join(", ");
  return `${labels.slice(0, SHOWN_TARGETS).join(", ")} +${String(labels.length - SHOWN_TARGETS)} more`;
}

/** The workspace tab that shows one scan's results (restorable: it only reads saved data). */
export function vulnScanResultPanelRequest(scan: Pick<VulnScan, "id" | "targets" | "startedAt">) {
  const summary = targetsSummary(scan.targets);
  return {
    id: `vulnscan-result:${scan.id}`,
    component: "vulnscanResult" as const,
    title: `Scan results · ${summary}`,
    params: { scanId: scan.id, label: summary },
  };
}
