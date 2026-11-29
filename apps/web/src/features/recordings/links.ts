import type { Recording } from "@pitikaconsole/shared";

/** The workspace tab that replays one recording. */
export function recordingPanelRequest(
  recording: Pick<Recording, "id" | "deviceName" | "protocol">,
) {
  return {
    id: `recording:${recording.id}`,
    component: "recording" as const,
    title: `Replay · ${recording.deviceName}`,
    params: { recordingId: recording.id, label: `${recording.protocol} ${recording.deviceName}` },
  };
}

/** The recording id an audit entry points to (session.open/close and recording.* entries). */
export function recordingIdOf(detail: unknown): string | null {
  if (typeof detail !== "object" || detail === null) return null;
  const value = (detail as Record<string, unknown>).recording;
  return typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value) ? value : null;
}
