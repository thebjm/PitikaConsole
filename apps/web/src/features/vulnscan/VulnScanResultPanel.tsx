import type { IDockviewPanelProps } from "dockview-react";
import { useHasRole } from "../../lib/session";
import { ScanView } from "./VulnScanPanel";

export interface VulnScanResultPanelParams {
  scanId: string;
  label?: string;
}

/** A "Scan results" tab: one vulnerability scan's progress and findings, on its own. */
export function VulnScanResultPanel({ params }: IDockviewPanelProps<VulnScanResultPanelParams>) {
  const allowed = useHasRole("operator");
  if (!allowed) {
    return (
      <p className="p-6 text-sm text-slate-500">
        Vulnerability scans need the operator or admin role.
      </p>
    );
  }
  if (typeof params.scanId !== "string" || params.scanId === "") {
    return <p className="p-6 text-sm text-slate-500">No scan selected.</p>;
  }
  return (
    <div className="h-full overflow-auto p-4 text-sm">
      <ScanView id={params.scanId} standalone />
    </div>
  );
}
