import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { DEFAULT_BRANDING, PRODUCT_NAME } from "@pitikaconsole/shared";
import type { Branding } from "@pitikaconsole/shared";
import { apiClient, queryKeys } from "./api";

/** Default PitikaConsole images (also used whenever no organisation logo is set). */
export const DEFAULT_MARK = "/brand/mark-64.png";
export const DEFAULT_LOGO = "/brand/logo-720.jpg";
export const DEFAULT_HOME_ICON = "/brand/home-icon.png";

/**
 * Organisation name and logo, from the public GET /branding (works before sign-in). Falls back
 * to the defaults while loading or when the server cannot be reached.
 */
export function useBranding(): Branding {
  const query = useQuery({
    queryKey: queryKeys.branding,
    queryFn: ({ signal }) => apiClient.getBranding(signal),
    staleTime: 60_000,
    retry: 1,
  });
  return query.data ?? DEFAULT_BRANDING;
}

/** Absolute URL of the organisation logo, or null when none is set. */
export function logoSrc(branding: Branding): string | null {
  return branding.logoUrl === null ? null : apiClient.resolveUrl(branding.logoUrl);
}

/** "Acme Ltd" or "PitikaConsole": the name shown next to the logo. */
export function displayName(branding: Branding): string {
  return branding.organizationName ?? PRODUCT_NAME;
}

/**
 * Browser tab icon and title follow the branding: the organisation logo replaces the favicons
 * (index.html keeps the defaults, restored on reset), and the title becomes "Acme – PitikaConsole".
 */
export function useBrandingDocument(branding: Branding): void {
  const src = logoSrc(branding);
  const type = branding.logoType;
  const name = branding.organizationName;
  useEffect(() => {
    const links = document.querySelectorAll<HTMLLinkElement>(
      'link[rel~="icon"], link[rel="apple-touch-icon"]',
    );
    for (const link of links) {
      if (link.dataset.defaultHref === undefined) {
        link.dataset.defaultHref = link.getAttribute("href") ?? "";
        link.dataset.defaultType = link.getAttribute("type") ?? "";
      }
      if (src !== null) {
        link.setAttribute("href", src);
        if (type !== null) link.setAttribute("type", type);
      } else {
        link.setAttribute("href", link.dataset.defaultHref);
        if (link.dataset.defaultType === "") link.removeAttribute("type");
        else link.setAttribute("type", link.dataset.defaultType ?? "");
      }
    }
    document.title = name === null ? PRODUCT_NAME : `${name} – ${PRODUCT_NAME}`;
  }, [src, type, name]);
}
