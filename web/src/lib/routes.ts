export const BETTER_EDITIONS_TAB = "/downloader?tab=better-editions";
export const mainRoutes = [
  { to: "/", label: "Home" },
  { to: "/libraries", label: "Libraries" },
  { to: "/downloader", label: "Discover" },
  { to: "/jobs", label: "Tasks" },
  { to: "/settings", label: "Settings" },
] as const;
