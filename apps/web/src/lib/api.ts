import { createApiClient } from "@pitikaconsole/shared";
import { platform } from "../platform";

export const apiClient = createApiClient({ baseUrl: platform.getServerBaseUrl() });

export const queryKeys = {
  health: ["health"] as const,
};
