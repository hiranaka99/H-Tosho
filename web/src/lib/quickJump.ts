import { mainRoutes, BETTER_EDITIONS_TAB } from "./routes";
export function destinations(galleries: boolean) {
  const groups: Record<
    string,
    { id: string; label: string; to: string; aliases: string[] }[]
  > = {};
  function add(group: string, label: string, to: string, ...aliases: string[]) {
    (groups[group] ??= []).push({ id: to, label, to, aliases });
  }
  for (const { to, label } of mainRoutes)
    if (galleries || to !== "/downloader") add("Pages", label, to);
  add("Libraries", "Review queue", "/libraries/review", "low confidence");
  add("Tasks", "Active", "/jobs?filter=active", "running");
  add("Tasks", "Needs attention", "/jobs?filter=failed", "failed", "warnings");
  add("Tasks", "Finished", "/jobs?filter=done", "done");
  if (galleries) {
    add("Discover", "Search", "/downloader?tab=search");
    add("Discover", "For you", "/downloader?tab=recommend", "recommendations");
    add("Discover", "Following", "/downloader?tab=watched", "watches");
    add("Discover", "Better editions", BETTER_EDITIONS_TAB);
    add(
      "Discover",
      "Downloads",
      "/downloader?tab=downloads",
      "download manager"
    );
  }
  function setting(
    tab: string,
    id: string,
    name: string,
    ...aliases: string[]
  ) {
    add("Settings", name, "/settings?tab=" + tab + "#" + id, ...aliases);
  }
  setting("kavita", "kavita-connection", "Kavita connection");
  setting("kavita", "library-folders", "Library folders", "paths");
  setting("kavita", "auto-scan", "Auto-scan", "scan interval");
  setting("sources", "metadata-providers", "Metadata providers");
  setting("sources", "title-language", "Title language", "titles");
  setting("sources", "doujin-features", "Doujinshi features");
  if (galleries) setting("downloads", "downloader", "Download settings");
  setting("notifications", "notifications", "Notifications");
  setting("account", "appearance", "Appearance", "theme");
  setting("account", "app-updates", "App updates");
  setting("account", "account-security", "Account security");
  return groups;
}
