import type GuacamoleNs from "guacamole-common-js";

export type Guacamole = typeof GuacamoleNs;

/**
 * guacamole-common-js is loaded on demand: it is only needed once an RDP/VNC/Telnet tab opens,
 * so the first page load stays small. Tests replace this module with a fake.
 */
export async function loadGuacamole(): Promise<Guacamole> {
  const module = await import("guacamole-common-js");
  return module.default;
}
