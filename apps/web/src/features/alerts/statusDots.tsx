import type { ConnectionStatus } from "@pitikaconsole/shared";
import { STATUS_DOT, serviceTitle } from "./alertHelpers";

/** One small dot for a service (in the connect menu). */
export function ServiceDot({ service }: { service: ConnectionStatus | undefined }) {
  const status = service?.status ?? "unknown";
  return (
    <span
      role="img"
      aria-label={service === undefined ? "not checked yet" : serviceTitle(service)}
      title={service === undefined ? "Not checked yet" : serviceTitle(service)}
      className={`inline-block h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[status]}`}
    />
  );
}

/** A row of "● SSH  ● RDP  ● HTTPS" chips under a device in the sidebar. */
export function ServiceChips({
  services,
  className = "",
}: {
  services: ConnectionStatus[];
  className?: string;
}) {
  if (services.length === 0) return null;
  return (
    <span
      data-testid="service-chips"
      className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] leading-4 text-slate-500 dark:text-slate-400 ${className}`}
    >
      {services.map((service) => (
        <span
          key={service.connectionId}
          title={serviceTitle(service)}
          className="inline-flex items-center gap-1 whitespace-nowrap"
        >
          <span
            aria-hidden="true"
            className={`inline-block h-1.5 w-1.5 rounded-full ${STATUS_DOT[service.status]}`}
          />
          <span className={service.alertsIgnored ? "line-through decoration-slate-400" : ""}>
            {service.label}
          </span>
          <span className="sr-only">{` ${service.status}`}</span>
        </span>
      ))}
    </span>
  );
}
