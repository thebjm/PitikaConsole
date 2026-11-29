import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Root } from "./components/Root";
import { registerServiceWorker } from "./platform/pwa";
import "./styles.css";

const container = document.getElementById("root");
if (!container) throw new Error("#root element missing from index.html");

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 10_000, refetchOnWindowFocus: true } },
});

// The offline app shell is for real deployments; in `vite dev` it would cache stale modules.
if (import.meta.env.PROD) registerServiceWorker();

createRoot(container).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <Root />
    </QueryClientProvider>
  </StrictMode>,
);
