import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider, createRouter } from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { routeTree } from "./routeTree.gen";
import { initSecurityLock } from "./lib/security-lock";
import { LangProvider } from "./i18n/LangProvider";
import "./styles.css";

if (import.meta.env.VITE_SECURITY_LOCK === "true") {
  initSecurityLock();
}

// Persist theme across page loads before first paint
const savedTheme = localStorage.getItem("theme");
document.documentElement.classList.toggle(
  "dark",
  savedTheme === "dark" || (!savedTheme && window.matchMedia("(prefers-color-scheme: dark)").matches),
);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, retry: 1 },
  },
});

const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

const root = document.getElementById("root");
if (!root) throw new Error("No #root element");

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <LangProvider>
        <RouterProvider router={router} />
      </LangProvider>
    </QueryClientProvider>
  </StrictMode>,
);
