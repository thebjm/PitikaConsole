import type RemoteClientNs from "@pitikaconsole/remote-client";

export type RemoteClient = typeof RemoteClientNs;

/**
 * @pitikaconsole/remote-client is loaded on demand: it is only needed once an RDP/VNC/Telnet tab opens,
 * so the first page load stays small. Tests replace this module with a fake.
 */
export async function loadRemoteClient(): Promise<RemoteClient> {
  const module = await import("@pitikaconsole/remote-client");
  return module.default;
}
