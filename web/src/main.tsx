import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import App from "./App";
import { ReloadPrompt } from "./components/ReloadMessage";
import { PageErrorBoundary } from "./components/PageErrorBoundary";
import { DownloadsProvider } from "./lib/DownloadsContext";
import { SettleTrackerProvider } from "./lib/SettleTrackerContext";
import { Toaster } from "./lib/toast";
import { AuthProvider } from "./lib/AuthContext";
import { ThemeProvider } from "./lib/theme";
import { SettingsDraftsProvider } from "./lib/SettingsDrafts";
import { NavigationGuard } from "./lib/NavigationGuard";
import { preloadRouteChunk } from "./lib/routeChunks";
import {
  prefetchLandingRouteData,
  readAuthSessionHint,
} from "./lib/authBootstrap";
// oxlint-disable-next-line import/no-unassigned-import -- loads global styles before React renders
import "./index.css";

// Fetch the landing page's chunk in parallel with the auth check instead of
// waiting for GET /api/auth/status to resolve before the route renders.
preloadRouteChunk(window.location.pathname);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      staleTime: 30_000,
    },
  },
});

if (readAuthSessionHint()) {
  prefetchLandingRouteData(queryClient, window.location.pathname);
}

const router = createBrowserRouter([
  {
    path: "*",
    element: (
      <PageErrorBoundary resetKey="app">
        <ThemeProvider>
          <AuthProvider>
            <SettingsDraftsProvider>
              <SettleTrackerProvider>
                <DownloadsProvider>
                  <App />
                  <NavigationGuard />
                  <Toaster />
                </DownloadsProvider>
              </SettleTrackerProvider>
            </SettingsDraftsProvider>
          </AuthProvider>
          {/* Outside the sign-in check, which can be refused as well. */}
          <ReloadPrompt />
        </ThemeProvider>
      </PageErrorBoundary>
    ),
  },
]);

const rootElement = document.getElementById("root");
if (!rootElement)
  throw new Error("The page has no #root element to render into");
ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </React.StrictMode>
);
