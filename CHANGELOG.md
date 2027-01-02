# Changelog

## v6.2.1

This patch fixes merges that could wait until timeout, misleading Kavita errors and unnecessary image requests during **Better Edition Search**.

- **Merging series.** If Kavita lists the moved files under more than one series, H-Tosho now reports the conflict as soon as it finds it. Cancelling a merge during verification also stops the wait.
- **Kavita sync and deletion.** When Kavita rejects a request or the connection fails, H-Tosho reports the error. Previously, a failed lookup could create a duplicate author or artist during sync, or make a series you tried to delete appear to be missing. **Undo this Task** also logs more detail when it can't verify a series or archive.
- **Better Edition Search** no longer immediately retries a missing image or a request that hit a source's rate limit. Cancelling the search also stops image retries.
- **Matching and Discover.** Automatic matching only searches for individual title parts when the title has a separator. Recommendations stop fetching tags they no longer need. Search results and **Following** update fewer cards as you browse.

### Upgrade notes

- **Docker installs must pull the new image.** Run `docker compose pull && docker compose up -d` in the folder with your `docker-compose.yml`.
- On first start after upgrading, H-Tosho saves a database copy in `backups` and runs migration 54 automatically. It removes obsolete cover history from before v6. Your covers in Kavita and the records of which covers H-Tosho wrote are kept. Restoring the removed history requires the pre-upgrade copy.

## v6.2.0

You can now manage several watches at once in **Following**, zoom in on a page with the mouse wheel, and start reading large E-Hentai galleries sooner.

- **Following → Watches** replaces the **Manage watches** side panel. Each row shows when a watch last ran and when it runs next. Select its find count to see the latest results, or choose **Add watch** to save a new search.
  - Filter by name, query or source, then select watches to pause, resume or remove together. Only selected watches visible through the filter are affected. Removing a watch keeps its existing finds.
  - Change **Check interval** or toggle **Active** in the row. On phones, use **⋯ → Edit watch** to change the interval. Set **Default interval** to **Off** to stop automatic checks for every watch.
- **Mouse-wheel zoom.** In series previews and gallery details, scroll over the image to zoom from 100% to 400% around the pointer. Drag to move around a zoomed page. The shortcut hint is gone, but the arrow keys still turn pages and **+** and **−** still zoom.
- **Faster E-Hentai and ExHentai previews.** Artist names, tags and the source link from search are available while the reader loads. You can start reading as soon as the first set of thumbnails arrives. Jumping ahead may take a moment while later thumbnails load. Downloads reuse the thumbnails already checked and still verify the complete page list before starting.

### Upgrade notes

- **Docker installs must pull the new image.** Run `docker compose pull && docker compose up -d` in the folder with your `docker-compose.yml`.
- There are no database changes.

## v6.1.2

This patch fixes **Unmatch** leaving old metadata and covers in Kavita, unchanged covers being offered as updates, and uneven page preview controls on phones.

- **Unmatch cleans up old matches.** Unmatching a series last synced more than 90 days ago removed the match but left its metadata and covers in Kavita, because H-Tosho had deleted its record of what it wrote. It now keeps that record for as long as a series is matched.
  - If an earlier version already deleted the record, Unmatch clears the fields that are locked in Kavita and still hold the match's values, and resets the locked covers that the match could have supplied. Fields and covers you protected in H-Tosho are kept.
- **Unchanged covers are no longer offered as updates.** When you review a provider update, **Replace cover** starts unticked if the provider still has the same covers as at the last apply. You can still tick it, and it starts ticked if Kavita has no cover.
- **Page preview controls line up on phones.** The page and zoom rows now have the same width, and the page menu is as tall as the arrows beside it, also on desktop. Disabled buttons in button groups keep an even border.

### Upgrade notes

- **Docker installs must pull the new image.** Run `docker compose pull && docker compose up -d` in the folder with your `docker-compose.yml`.
- There are no database changes.
- **Before you unmatch an old series with a cover you uploaded and locked in Kavita yourself**, protect the cover under **Protected from H-Tosho sync**. If the record of that match is gone, H-Tosho can't tell your cover from its own and resets it.

## v6.1.1

This patch fixes early download retries, missing or repeated provider updates on **Home**, and artists who kept turning up in **Suggested Follows**.

- **Downloads**
  - When a source asks H-Tosho to wait before trying again, gallery and page requests now respect that delay for up to five minutes. A four-minute wait could previously turn into one minute or less.
  - **Retry** and **Resume** stay available for older failed and paused downloads, even with 2,000 newer downloads in the queue.
  - Page 10,000 now comes after page 9,999 in readers that sort files by name.
- **Provider updates on Home**
  - Home warns you when **Apply & Sync** would clear a description. If the provider adds a volume cover and replaces another, Home reports both.
  - A new default title no longer prompts you to replace a title you picked or one already in Kavita. H-Tosho also rejects replies for a different provider or entry.
  - Dismissed changes stay hidden when you temporarily protect a field or change **Title Language** without a new title proposal.
  - Checks scheduled 31 to 60 days apart stay on schedule when old Tasks leave the history.
- **Suggested Follows**
  - Suggestions leave out names that Follow cannot accept. For names containing `$`, H-Tosho offers a source that keeps the full name.
  - Existing E-Hentai watches using `a:` and Hitomi watches with backslashes in artist names now count as follows. Dismissed artists stay hidden even after 1,000 more dismissals.
  - When choosing a source, H-Tosho counts a downloaded gallery once even if you also picked **More like this**. Your likes still boost the artist's ranking.

### Upgrade notes

- **Docker installs must pull the new image.** Run `docker compose pull && docker compose up -d` in the folder with your `docker-compose.yml`.
- On first start, H-Tosho saves a database copy and runs migration 53 automatically. It keeps the last provider check date for each Kavita connection when Task history is cleared.

## v6.1.0

This release makes H-Tosho quicker to get around. **Quick jump** takes you straight to any page or setting, series actions open with a right-click, and Libraries, Discover and Tasks fit properly on phones.

- **Quick jump.** Press **Ctrl+K** (**⌘K** on Mac), choose **Quick jump** below the logo, or tap the magnifying glass on a phone. Type a page, Task status or setting, such as `failed` or `title language`, and press **Enter**. It finds places in H-Tosho, not titles.
- **Series actions on right-click.** Right-click a cover in **Libraries**, or focus it and press **Shift+F10**, for the same actions as its **⋮** menu.
- **Page slider in previews.** Drag it to see the page number and release to load that page. Phones now show the zoom level too; tap it to reset.
- **Tasks.**
  - The task type filter opens beside the search box and shows the type you picked.
  - On wide screens, drag the divider next to an open Task to resize its details. Double-click it to go back to the normal width.
  - On smaller screens, the details slide over the list.
- **Find a watch by typing.** With more than ten watches to choose from, the **Watch** filter in **Following** can be searched by name or provider.
- **Folder path when choosing an archive.** The ComicInfo editor's file browser shows the folders you came through, so you can jump back to any of them.
- **Better on phones.**
  - Status filters in **Libraries** and provider filters in **Identify** stay on one row, with counts below the labels.
  - The selected tab in **Discover** always scrolls into view. **Downloads** could be cut off before.
  - Page numbers are a list, so you can go straight to any page of results.
  - The search box in **Discover** uses the full width, and the navigation menu has one close button instead of two.
- **Clearer screens.**
  - An empty download queue links to the next step: **Set output folder**, or **Search galleries** once a folder is set.
  - **Settings**, **Home** and page previews show their keyboard shortcuts.
  - Search boxes, empty pages, error messages and spacing are consistent across the app.

### Upgrade notes

- **Docker installs must pull the new image.** Run `docker compose pull && docker compose up -d` in the folder with your `docker-compose.yml`.
- There are no database changes.

## v6.0.1

This patch fixes **For you** picks disappearing for the rest of the day when Hitomi couldn't be reached at the wrong moment. It only affected you if you have banned tags set.

- **A failed Hitomi check no longer empties your picks.** H-Tosho checks picks against your banned tags on Hitomi. When that check failed, it could save an empty list for the day.
  - When you hide, like, mute or undo, picks that couldn't be checked are hidden and come back once Hitomi responds. Picks that were already checked stay visible.
  - **Refresh picks** keeps your current picks and tells you to try again in a few minutes.
  - If the day's first picks can't be checked, H-Tosho tries again every minute instead of leaving the day empty.
- **Updated dependencies**, including Hono 5.0.3 and React Router 8.5.5.

### Upgrade notes

- **Docker installs must pull the new image.** Run `docker compose pull && docker compose up -d` in the folder with your `docker-compose.yml`.
- There are no database changes.
- If today's picks are already empty, use **Refresh picks** after updating.

## v6.0.0

**Better Edition Search** is faster on nHentai and E-Hentai, and actions on one series no longer touch other series' files when several share a folder. This release also makes H-Tosho simpler: updating from inside the app, cover history and folders for followed searches are gone. Please read the upgrade notes first.

- **Faster Better Edition Search.** E-Hentai/ExHentai now asks for several artists in one search, and nHentai runs up to three searches at once. nHentai no longer fails with "artist listing was incomplete", and E-Hentai galleries that say "decensored" only in their title are found too.
- **Series that share a folder stay separate.** When several series have their files in one folder, H-Tosho now changes only the files Kavita lists for the series you picked. Before, deleting or matching one series could delete or rename another's files.
  - This covers **Delete files**, title and ComicInfo writing, cover repair, merging, page previews, Better Edition Search for a series, and undo.
  - The **Delete files** dialog says how many files will be deleted and how many stay. Files Kavita hasn't scanned yet are kept, and nothing is deleted when Kavita lists no files for the series.
- **Updating is now one command.** H-Tosho no longer updates itself. **Settings → Account → App updates** still tells you about new releases and shows the command for your setup, ready to copy. If a tab was open during an update, it says **H-Tosho was updated** and offers **Reload**.
- **Followed searches are one list.** Folders are gone, and **Manage watches** shows every followed search together. Your followed searches, their finds and their settings are kept, and **Following** can still be filtered by watch or source.
- **Merges start without the extra tick.** You no longer have to confirm that you reviewed the current protection before a merge. Locked titles still block it, and the protection summary appears only when it matters.
- **Cover history and cover restore are removed.** H-Tosho no longer keeps original covers, and undoing a Task leaves its covers as they are.
- **Simpler controls.**
  - A suggested artist has one **Search** link, which searches all sources.
  - Switching a search from Hitomi to another source leaves out Hitomi's sort commands and says so.
  - Libraries no longer have their own provider order. The one in **Settings** applies to all of them.
  - Many labels and error messages are shorter, and protected fields are shown by name.
- **Fixes.**
  - If a series' current tags can't be read from Kavita, H-Tosho reports it instead of overwriting them.
  - A download cancelled just before H-Tosho shuts down stays cancelled.
  - A search stops with an error when your banned tags can't be read, instead of ignoring them.
  - Changing an unrelated downloader setting no longer ends a running **All sources** search.
  - Credits with accented Latin, Greek or Thai letters now match in **All sources**, and quoted terms in followed searches count under their full name.
  - Hitomi names and banned tags that contain a second colon now work.
  - E-Hentai requests time out properly, and a refused page gets a clearer message.
  - AniList one-shots are marked as such, and stray spaces around AniList and MyAnimeList titles are removed.
  - Merging into a folder outside every Kavita library ends with a warning, and archives over 4 GiB get a clear message.
  - Repeated tags can be edited in the ComicInfo editor.
  - Closing an open Task with Escape keeps the current filter, and clicking a tag only one source supports closes the gallery details.
  - When a library setting can't be saved, the page shows the saved value again. When a restore fails, it explains why and links to the history.
  - A library that is a whole drive can be excluded.

### Upgrade notes

- **Docker installs must pull the new image.** Run `docker compose pull && docker compose up -d` in the folder with your `docker-compose.yml`. This is also how you will update from now on.
- The database is updated automatically on the first start (1 migration, 52: removes old Tasks of types that no longer exist) after a copy of the database is saved.
- **Saved original covers can no longer be restored.** If you kept cover history, restore the covers you want back before you update. `HTOSHO_COVER_HISTORY_LIMIT_MIB` no longer does anything and can be removed.
- Reload tabs that were open during this update.
- To find the additional E-Hentai galleries for artists already searched, run **Search everything again** once in Better Edition Search.
- `GITHUB_TOKEN` and `HTOSHO_UPDATE_REPO` are no longer read. If you need a token for update checks, set `HTOSHO_GITHUB_TOKEN`.
- **For scripts that use H-Tosho's API:**
  - Removed: `GET /version`, `/logs`, `/history`, `/series/:id/history`, `/watched-searches/new`, `/downloads/:id`, `/doujin/providers`, `/doujin/better-editions/search` and `/recommendations/libraries`; `POST /app-update/apply` and `/app-update/dismiss-rollback`; everything under `/watched-search-folders`; and the cover routes of the metadata history.
  - Changed: `/doujin/search` always returns pages, `POST /downloads` takes only plain downloads (merged ones go to `/downloads/merged`), `sync-series` Tasks need `seriesIds`, the `match-library` and `clear-overrides` Tasks are gone, and `POST /watched-searches/check` needs a JSON object.
  - Links to old Settings pages and `?tab=unified` no longer redirect.

## v5.3.0

**Better Edition Search** now finds uncensored editions it used to miss and compares covers and pages with your copy, so each find says how sure the match is. **All sources** search reads titles, phrases and tags the same way on every source and merges their results properly, previews and nHentai searches are faster, and you can delete a single file from a series.

- **Better Edition Search compares images.** Each find's cover is compared with your copy's, and when that doesn't settle it, Hitomi and nHentai finds are checked on inside pages too. Images are compared on your server and yours are sent nowhere.
  - Cards in **Discover → Better editions** say **Cover matches**, **Pages match**, **Pages look different** or **Title match only**.
  - They also compare page count and, where known, resolution with your copy (`1280×1810 → 2560×3620 · 32 → 31 pages`), and note **Lower resolution** or **Fewer pages** when you would lose something.
  - Uncensored galleries by the same artist are found even under a different title, including extended releases on Hitomi and nHentai. A find under a different title downloads without the **Download better edition** review, which compares titles only.
  - Repeat searches are quicker, because H-Tosho keeps short fingerprints of the images it compared, never the images. A search also says how many galleries could not be fully compared.
- **More better editions recognised.** This applies in Better Edition Search, Discover and Following.
  - Labels after a dash (`Title - Decensored Version`), a source's alternate title, and either half of `Title A | Title B` or `Title A - Title B` now match your copy. Sequels, chapters, volumes and extras stay apart.
  - The censorship tag is no longer lost on Hitomi and nHentai galleries with more than 40 tags. Earlier downloads affected by this are checked in the background, so copies that are already uncensored are no longer offered a better edition. Your files aren't changed.
- **Fewer repeated finds.** Queueing or downloading a better edition hides the other finds for the same copy, and they come back if the download fails or is cancelled. Works you already own uncensored under another title are left out.
- **Delete one file from a series.** **Delete one file** in a series' **⋮** menu on **Libraries** lets you pick a single `.cbz` to delete permanently and asks Kavita to rescan. When several series share a folder, the other series' files are left out.
- **Search tags in All sources.** `tag:`, `female:` and `male:` now work in **All sources** search, also as exclusions and combined with other filters, and autocomplete suggests tags from every source. `tag:` finds a tag however a source files it. nHentai doesn't separate male and female tags, so it matches both and says so beside its name.
- **All sources reads titles and phrases the same everywhere.**
  - Titles with a colon (`Re:Zero`) and quoted phrases now run on Hitomi too, matched against titles, tags, parodies, characters, artists and circles. **Load more** keeps looking when a rare phrase gives a short page. Following such a search watches the other sources but not Hitomi.
  - The word "or" in a title (`trick or treat`) is no longer an operator on Hitomi, and punctuation around a word (`love live!`) no longer hides its results there.
  - Two different `language:` filters now ask you to choose one, instead of E-Hentai silently using the last.
- **All sources: Newest now includes every source.** nHentai's search results carry no upload date and used to fill every page ahead of the other sources. H-Tosho now estimates those dates to place nHentai cards among Hitomi.la and E-Hentai/ExHentai ones, with at most two extra nHentai requests for each batch of results. An estimate is never shown as the upload date, and when dates can't be estimated the sources take turns. Without an nHentai API key, the first page can take a few seconds longer.
- **All sources: one card per work.** Copies of a work now share a card even when a source adds an event, circle, parody, language or translator to the title, lists only one side of a `Japanese | English` title, or credits the circle instead of the artist. Copies by different translators, other editions, and chapters or volumes stay on separate cards.
- **Faster previews and nHentai results.** Flipping quickly through an E-Hentai/ExHentai preview no longer waits for the pages you skipped. nHentai results appear right away, and their artists and tags fill in a moment later.
- **Confirmation dialogs fit short screens.** Long text scrolls, and the buttons stay visible.

### Upgrade notes

- **Docker installs must pull the new image.** This release adds a server runtime dependency (`sharp`, which reads images), so **App updates** can't install it in place.
- The database is updated automatically on the first start (6 migrations, 46 to 51, for Better Edition Search and the editions of earlier downloads) after a copy of the database is saved.
- **The first Better Edition Search takes longer.** It covers every copy again with the new matching and compares covers. Finds and dismissals are kept, and existing finds show the new details once a search sees them again. nHentai limits how fast images can be requested, so a large library there takes the longest.
- With doujinshi features on, H-Tosho asks Hitomi and nHentai once for the full tags of earlier downloads that had 40 or more, a few at a time. A large library can take a day or more.

## v5.2.0

Clicking **Already have it** on a **For you** recommendation now lets you link the gallery to a local `.cbz` archive in your library so **Discover** search displays it as **In library** as well.

- **Link "Already have it" picks to local archives.** Choosing **Already have it** in a **For you** card's **Tune recommendations** menu (on Discover or Home) opens a picker where you can search your indexed and untagged library `.cbz` archives — with closest matches ranked first — or browse your library folders directly. Selecting a file and choosing **Link & hide** maps the gallery ID to that `.cbz` in H-Tosho's database without modifying the archive on disk, hides the pick without counting against its artist or tags, and immediately marks the gallery as **In library** across Discover search, All sources, Gallery Details, and download duplicate checks while the file exists on disk.
- **Reversible and optional.** You can still choose **Hide without linking** to dismiss a pick in one step, and **Undo** removes both the dismissal and the archive link. Linking an alternate edition to an already-downloaded `.cbz` keeps the original download's metadata intact.

### Upgrade notes

- No runtime dependency or image changes, so **App updates** can install this release in place.
- The database is updated automatically on the first start (1 migration: adds the `owned_archive_links` table) after a copy of the database is saved.

## v5.1.0

**For you** recommendations now rank galleries by what sets your library apart instead of favouring galleries with many tags, and hiding a pick lets you tell owned works apart from dislikes. Automatic matching settles far more ties on its own by using linked sources, Kavita's saved provider IDs, and pilot/coloured-edition rules, while keeping a series' other web links intact. Discover also recognizes more owned doujins and handles incomplete provider results without breaking badges.

- **Better For you recommendations.** Tags now score by how much more common they are in your library than on Hitomi instead of adding a flat amount per match. Circles and characters count alongside artists and series, `female:` and `male:` tags stay separate, one- and two-star ratings in Kavita count as dislikes, and up to two of the twelve picks explore something a little different. **For you** also hides works you already own in another language, another censorship edition, or with slightly different page counts (uncensored editions still appear under **Better editions**, and the duplicate check before a download is unchanged).
- **Tell owned picks from dislikes.** In a **For you** card's **Tune recommendations** menu, hiding a gallery now offers **Already have it** and **Not interested**. **Already have it** hides the gallery without counting against its artist or tags and names the closest match in your library; **Not interested** gently lowers similar picks and fades over about a year, while barely affecting tags most of your picks share. Earlier dismissals stay hidden without influencing future picks.
- **Smarter automatic matching.**
  - **Linked entries across sources count as one.** When AniList, MangaDex, and MyAnimeList link their entries to each other, they no longer tie against each other; automatic matching picks the first source in your provider order. Works you rejected on Home are also never applied automatically.
  - **Pilots and coloured editions no longer block matches.** One-shots (such as pilot chapters) lose a title tie when Kavita counts more than 150 pages, and MangaDex coloured editions (**Official Colored** / **Fan Colored**) lose a title tie unless your series name mentions colour.
  - **Uses AniList and MyAnimeList IDs saved in Kavita.** When Kavita already stores an AniList or MyAnimeList ID (from ComicInfo links, Kavita+, or your own edits), H-Tosho uses it to settle title ties and accept partial (72%+) title matches, while still asking if part numbers differ, another title fits better, or IDs disagree. IDs that may have come from a link H-Tosho itself wrote are ignored. Matching candidates are marked **ID saved in Kavita** on Home and in Identify.
- **Keep a series' other web links.** **Apply & Sync** now adds the match's link to the web links a series already has in Kavita instead of replacing them all. Changing a match replaces only the previous match's link, **Unmatch** removes only its own, and **Identify** previews the combined links before applying.
- **Recognize more owned doujins.** **Discover**, **Following**, **Better Edition Search**, and download review now read provider IDs from CBZ filenames (such as `Title [hitomi-301].cbz`) even without ComicInfo.xml to show **In library**. Metadata checks also catch re-uploads under new IDs on the same provider, keep alternate titles and circle credits in **All sources** search, allow up to two extra pages (capped at 10% of the shorter copy) when title and artist match, and match an artist against circle or title credits when page counts match, marking them **Possible duplicate**. Different known languages stay separate.
- **Fixes.**
  - A Discover result with a missing language or page count no longer rejects the whole duplicate-check batch or breaks **In library** / **Possible duplicate** badges on the rest of the page.
  - Updated Hono to 4.13.26.

### Upgrade notes

- **Docker installs must pull the new image.** This release updates a server runtime dependency (`hono`), so **App updates** can't install it in place.
- The database is updated automatically on the first start (1 migration: adds a dismissal reason column to `dismissed_galleries`) after a copy of the database is saved. Earlier dismissals stay hidden and no longer affect **For you** scoring.
- Series already waiting under **Matches to review** stay there until you run **Auto-match N unmatched**, which applies any matches that are now certain. Web links replaced by earlier versions are not restored automatically.

## v5.0.0

Automatic matching is now much more careful: it leaves the series you already had alone and applies only matches it is certain of, and a whole matching Task can be undone. Doujinshi features are now optional, light novels are told apart from manga, you can choose the title language, and Docker images are available for ARM64.

- **Safer automatic matching.** The first time H-Tosho scans a library, it records the series already there and never changes them on its own. Their matches appear under **Matches to review** on Home instead. For series added later, a match is applied without asking only when the titles are the same or nearly the same, the part numbers agree and no other entry fits equally well. Before, a 72% title match was enough. Anything less certain waits for your review. **Auto-match N unmatched** still covers existing series when you ask for it, under the same rule.
- **Kavita locks are respected.** Automatic matching keeps every field you locked in Kavita, including the title inside CBZ files, and the Task lists them under **Kept protected**. To write a locked field, select it yourself and choose **Apply & Sync**.
- **Undo a matching Task.** Open a finished matching Task and choose **Preview undo** to see the earlier values, then **Undo this Task** to bring them back. Previous matches return and new ones are cleared. Series you edited since are skipped, and scans won't reapply a cleared match. This works for Tasks that run after the upgrade.
- **Doujinshi features are optional.** New installs are asked whether to show adult content from gallery sites. While the features are off, Discover, gallery sections and download settings are hidden and H-Tosho contacts no gallery site. Turning them off keeps your files, follows and history. Change it under **Settings → Sources → Doujinshi features**.
- **Light novels and manga.** H-Tosho follows Kavita's library type, or the **Content type** you choose under **Library tools**. Light-novel libraries are matched only with novels, and in manga libraries a manga wins a tie with a novel. Each candidate now shows its type.
- **Title language.** Choose English, romaji, native, the provider's default or **Keep current title** under **Settings → Sources → Title language**, and override it for one library in **Library tools**.
- **Move Kavita to a new address.** H-Tosho recognizes the same Kavita server at a new address and moves your matches, Protected Fields, settings and history with it. When it can't tell, it asks before saving. The Auth Key has to be entered again when the address changes, so a saved key is never sent to another server.
- **Stay signed in.** Sessions survive restarts and updates, for up to 30 days. Changing your username or password signs out every other browser, and a [forgotten password](README.md#reset-a-forgotten-password) can be reset from the command line.
- **A database copy before every upgrade.** When a new version has to upgrade the database, H-Tosho first saves a copy in the `backups` folder of its data folder and keeps the last two. The README explains [how to restore one](README.md#restore-a-database-copy).
- **ARM64 and smaller Docker image.** The image is now published for `linux/arm64` as well as `linux/amd64`. It no longer contains build tools and frontend packages, which makes the amd64 image about 45% smaller.
- **Age rating on adult downloads.** New adult downloads carry the **Adults Only 18+** rating in ComicInfo.xml, so Kavita's account age restrictions apply to them. Existing files stay as they are.
- **Notice about usage reports.** Home now explains the anonymous usage report, with a button to turn it off. New installs send nothing until that notice has been shown.
- **Faster with large libraries.** Libraries on network storage, long download histories and several open tabs put less load on the server. Duplicate checks remember archives they have already read, Following history and Better editions load faster, idle recommendations no longer wake network drives, and all tabs share one download connection.
- **Everyday use.** A tab left open during an update offers a **Reload** instead of failing. **Back** and **Forward** return to the spot where you left a page. Leaving the ComicInfo editor with unsaved edits asks first, and dismissing a message no longer closes the dialog behind it.
- **Fixes.**
  - Discord alerts refused by a rate limit are sent again, up to three times, instead of being lost.
  - A Protected Merge that is retried after a crash or an interruption records the right file for its downloads, also when the library is reached through a linked folder.
  - A title with characters that XML can't hold is written the same way to Kavita and to CBZ files.
  - Titles in Japanese, Korean, Chinese, Cyrillic and other scripts are compared by their own letters when matching.
  - A provider update you dismissed no longer comes back because its volume covers couldn't be read once.
  - Switching a search between Hitomi.la, nHentai and E-Hentai keeps its filters and exclusions.
  - A Hitomi search that couldn't read the site's index reports an error instead of showing incomplete results.
  - A temporary E-Hentai ban is reported as a ban, and a broken redirect from an image host can no longer stop the server.
  - Download progress reconnects by itself after the server restarts.
  - H-Tosho starts when its folder is reached through a link.

### Upgrade notes

- **Docker installs must pull the new image.** The image itself changed, so **App updates** can't install this release in place.
- **You need to sign in once after upgrading.** After that, sessions survive restarts.
- **Automatic matching does less on its own.** Series that used to be matched on a similar title now wait under **Matches to review**. Libraries that an earlier scan clearly covered keep matching new series. If H-Tosho can't tell whether a library was scanned before, it treats the series already there as existing ones and leaves them alone.
- **Scripts that call H-Tosho's API** must now send the header `X-H-Tosho-Web-App: 1` on every request that changes something, including sign-in. A reverse proxy has to let that header through.
- The database is upgraded on the first start (14 migrations) after a copy is saved. This needs free disk space for the copy. H-Tosho stops without changing anything if it can't write it. To return to an older version, restore that copy.
- Upgraded installs keep doujinshi features on, the provider's default titles and their usage report setting.
- Archives deleted outside H-Tosho can take up to 60 seconds to disappear from Better editions.

## v4.8.0

**All sources** search on the Downloader can now be sorted, with results from every source merged in date order. This release also adds an anonymous daily usage report, which is on by default and can be turned off in Settings.

- **Sort All sources search.** A sort menu next to the search box offers **Newest** (the default), **Popular — today**, **Popular — this week** and **Popular — this month**. Under **Newest**, results from Hitomi.la, nHentai and E-Hentai/ExHentai are merged into one newest-first list by each source's own upload date, so the first page appears once every source has answered. A page can end with fewer than 25 entries when a source needs more requests before the order is certain; **Load more** carries on. Under a Popular sort each source's results appear as soon as it answers. E-Hentai/ExHentai has no popular order, so it is skipped and its chip reads **Sort not supported**. Changing the sort re-runs the search from the first page. A source you **Retry** adds its results below the cards already shown, then joins the date order as you load more. Following a sorted search still checks for the newest galleries.
- **Anonymous usage data.** Once a day, H-Tosho sends a small anonymous report so its developer can see how many installs there are and which sources and features they use. It holds the app version, how H-Tosho was installed, the platform, which sources and features are set up, and ranges such as how many series are matched, under a random ID created for this install. It never includes addresses, user names, API keys, passwords, cookies, searches, tags, titles, file names, paths or exact counts, and your IP address isn't stored with it. The first report goes out 10 minutes after H-Tosho starts, and each one is noted in the server log. To turn it off, switch off **Send anonymous usage data** under **Settings → Account → Usage data**, which also deletes the ID, or set `DO_NOT_TRACK=1` in H-Tosho's environment. The README's [Anonymous usage data](README.md#anonymous-usage-data) section lists every field.

### Upgrade notes

- **Usage reports are on after upgrading.** Existing installs start sending the anonymous report 10 minutes after they restart on this version. Turn it off as described above if you don't want to send it. Both Compose files now carry a commented `DO_NOT_TRACK=1` line you can uncomment.
- No database migrations, and no new runtime dependencies, so **App updates** can install this release in place.

## v4.7.0

Most of this release is about speed. Pages open sooner, clicks take effect at once instead of waiting for the server, and scans, syncs, searches and downloads take less time. Reviewing a provider update now shows which volume covers changed, Libraries gets faster bulk selection, and the app uses new typefaces.

- **Volume covers in update reviews.** When a provider update changes volume covers, the Review update dialog has a **Volume covers** section. Each new or updated volume shows Kavita's current cover beside the proposed one, unchanged volumes fold away, and any cover can be enlarged. Proposed covers that have no matching Kavita volume are marked "no volume to apply to".
- **Bulk selection on Libraries.** Shift+click selects every series between the last one you clicked and this one. The selection bar has **Select page** and **Select all matching**, long selections fold behind a **+N more** toggle, and bulk unmatch shows its progress as it goes.
- **Answers before the server does.** Most actions now update the screen at once and roll back with a message if the server refuses. This covers triage on Home, Protected Field toggles in the Identify dialog, auto-match and unmatch on Libraries, download controls, dismissing and restoring finds and Better editions, managing watches and folders on Following, Suggested follows, recommendation feedback and library toggles, clearing failed Tasks, and Metadata Provider switches in Settings.
- **Faster pages.** The first screen appears sooner after a reload, switching pages and libraries no longer flashes, and hovering a link, library tab, card or Next button loads what it opens ahead of time. Pages that haven't changed are answered from cache, so Home, Libraries, Tasks and Following refresh with far less work. Paging and filters keep the current cards on screen until the next ones arrive, and **Back** returns to a finished search without running it again.
- **Faster Identify.** Opening a series loads its candidate, applied cover and volume covers together, the next item in the Review Queue loads ahead, and a pasted Manual URL or artist URL takes one round-trip. Metadata Provider lookups are cached for a few minutes, while scheduled refreshes still fetch fresh data.
- **Faster Kavita work.** Scans finish waiting sooner, and Apply & Sync, Unmatch, cover repair, matched-series refresh and Protected Merges make fewer round-trips and no longer block the server on disk access.
- **Faster Discover search.** Hitomi, nHentai and E-Hentai searches return sooner, and tag suggestions in the search box arrive faster without holding up the search. Covers load more reliably when Hitomi moves its images.
- **Faster downloads.** Queuing an E-Hentai gallery takes one request instead of reading every thumbnail page, so it no longer takes 10 to 30 seconds. **Download each** checks for duplicates once for the whole batch. Archives are written in larger blocks, duplicate badges no longer stall while a library is rescanned, and the Download Manager stays smooth with a long history.
- **Better editions and Following.** The waiting count on Home and the Better editions tab no longer slow the server down. Better Edition Search runs several Hitomi queries at once. Following checks Hitomi watches three at a time, and recommendations load without contacting Hitomi when nothing has changed.
- **Tasks and Settings.** An active Task's details fetch only new log lines. **Save all** in Settings saves independent sections at the same time and says which sections it couldn't save, keeping their changes. Saving the Kavita connection tests it once.
- **One name for each download state.** Downloads, the sidebar, Following cards, Home and the gallery details now use the same labels: Queued, Resolving, Downloading, Packing, Paused, Retry scheduled, Failed, Cancelled and Completed. A download that is being packed can no longer be paused or cancelled.
- **Page previews.** The current page stays visible while the next one loads, and the archive, Edit ComicInfo and Protected Merge dialogs open faster.
- **New typefaces.** Headings use Rubik and body text uses Figtree, replacing Montserrat and Roboto.
- **Fixes.**
  - On Windows, a series whose Kavita folder differs from the disk only in letter case can now be deleted instead of being refused.
  - Library Path Mappings that name the same Kavita drive in different letter case, such as `Z:\` and `z:\`, are refused when saving. A path that hides `..` behind spaces is refused too.
  - A library sync shows Syncing until its result arrives, instead of briefly showing the old status.
  - In-app update status no longer undercounts active downloads once there are more than 100 completed ones.

### Upgrade notes

- **Docker installs must pull the new image.** This release updates the server's runtime dependencies, so **App updates** can't install it in place.
- The database is updated automatically on the first start (three migrations: watch counts, stored series metadata for recommendations, and indexes for Better editions).
- **Library Path Mappings:** if your settings hold two mappings for the same Kavita drive in different letter case, only the first is used. Translation already ignored the second, and the next save drops it.
- New Hitomi galleries can take up to 4 minutes longer to appear in keyword searches, and edits to Kavita tags can take up to an hour to reach recommendations.

## v4.6.0

H-Tosho can now look for uncensored or decensored editions of galleries you already own. Title syncs keep a series' edition label, series with no cover get one, and Home and Tasks are easier to work through.

- **Find better editions.** Discover has a new **Better editions** tab. Tick the Kavita libraries to search and choose **Find better editions** to look on Hitomi, nHentai and E-Hentai for uncensored or decensored editions of galleries you own. One Task covers every ticked library and skips what it searched in the last 30 days; **Search everything again** ignores that. A series' ⋮ menu on Libraries runs the same search for one series. Each find shows the gallery it improves on, with **Download** and **Dismiss**, and Home shows how many are waiting. Nothing is downloaded, replaced or deleted automatically. Once one edition of a work is downloaded, finds of the same work on the other sites leave the list. nHentai can't search "uncensored" and "decensored" together, so a gallery marked only "decensored" in its title can be missed there.
- **E-Hentai in Better Edition Search.** While an E-Hentai account is saved, the search also covers E-Hentai or ExHentai, whichever the account uses. It shares E-Hentai's request limit with downloads, searches and Following, so those are slower while it runs. Without an account E-Hentai is skipped. If E-Hentai reports an exhausted quota, a ban, too many requests or a rejected account, the search stops on E-Hentai at once and covers the remaining artists next time.
- **Edition labels stay in titles.** When a Metadata Provider title is applied, from the Identify dialog, automatic sync or auto-match, a label such as "(decensored)" or "[Uncensored]" stays in the series title. It is added when the series' Doujin Provider tags say the release is uncensored. In the Identify dialog you can choose the plain title instead, and H-Tosho remembers that choice for the series.
- **Missing covers are repaired.** A series with no cover in Kavita gets one: Kavita is asked to refresh the series, and if it still has no cover, H-Tosho uploads the first page of the first archive. This runs from **Use first page** in the Identify dialog, and automatically after an unmatch, a finished download and a Protected Merge. Each repair has its own Metadata history entry.
- **Dismiss tasks from Needs attention.** Dismiss one task, or all of them with **Dismiss all**, without deleting it or its logs. Restore a dismissed task from its details. Protected Fields that Apply & Sync leaves unchanged are now listed as **Kept protected** instead of counting as a warning.
- **Home.** The waiting strip shows only what needs you, such as failed downloads and uncertain matches. Provider updates sit beside New in Following, and row actions sit next to the covers. Rejecting a match, dismissing an update and similar actions can be undone from a bar on the card. Scans can be cancelled and failed update checks and syncs retried from Home. On desktop, **R** reviews the next match or update, **J** and **K** move between matches, and **Enter** opens the selected one. Recent activity explains failed syncs in plain words; a series or volume number such as 404 is no longer mistaken for an HTTP error.
- **Search suggested artists.** An artist in Following's Suggested follows has a **Search** button that runs the artist search on Hitomi, nHentai, E-Hentai or All sources. **Back** returns to the same place in Following.
- **Faster dismissals.** "Don't recommend this gallery" hides the card at once instead of after several seconds, and puts it back if the server refuses. Like, mute and undo are faster too.
- **Clearer auto-match.** The library button now reads **Auto-match N unmatched**, and its tooltip says that it applies each confident match without asking.
- **Fresher pages after Tasks.** When a Task or download finishes, every page showing data it changed refreshes, including Home's provider-update card and open series details.
- **Series folders.** H-Tosho finds a series in any folder of a multi-folder Kavita library, using the most specific Library Path Mapping when one applies. Deleting a series, rewriting ComicInfo titles and uploading covers now happen only in the series' own folder. When its archives can't be reached, Apply & Sync applies the other metadata, leaves out the title rewrite, and says which folder to mount or map.
- **Archive and ComicInfo fixes.**
  - Titles with `&`, `<` or `>` are written to archives without a false "verification failed" error.
  - A failed title rewrite now also removes the ComicInfo.xml it added, so a series can no longer split.
  - Archives packed on macOS no longer use a hidden `__MACOSX` file as their first page or count its pages twice.
  - A commented-out ComicInfo field is no longer read as a value.
- **Download names.** Long Japanese, Chinese and Korean titles are shortened to fit the 255-byte filename limit, so their downloads no longer fail on Linux. Existing downloads keep their names.
- **Scraped titles.** Invalid character codes in E-Hentai, Hitomi and MyAnimeList pages are kept as written instead of crashing the request or adding invisible characters, and E-Hentai titles are no longer decoded twice.
- **All sources search.** Punctuation in a title, such as `Re:Zero`, `Fate: Stay Night` or `Sword Art - Extra`, is searched as text instead of being read as a filter or an exclusion.
- **Theme.** With the theme set to System, H-Tosho follows a change of your system's light or dark mode right away.

### Upgrade notes

- **Series outside Kavita's folders:** if H-Tosho can't reach a series' archives at the path Kavita reports, title rewrites, deleting the series and cover uploads for that series are skipped. Mount the library at the path Kavita uses, or add a mapping under **Settings → Kavita → Kavita library folders**, to allow them.
- The database is updated automatically on the first start. This release doesn't change the Docker image's `Dockerfile` or runtime dependencies, so Docker installs can update from **App updates**.

## v4.5.0

H-Tosho can now watch E-Hentai searches on **Following**, and each site's search now does what the query says. Libraries, repeat searches, and download history are also faster.

- **Watch E-Hentai searches.** Choose **Watch** on an E-Hentai search, or add an E-Hentai watch on **Following**. E-Hentai watches need an E-Hentai account saved in Settings, and Suggested Follows offers E-Hentai only while one is saved. A watch keeps its search language, English unless the query names another. Each check takes several seconds and shares E-Hentai's request limit with downloads and searches, so the add-watch form and the **Watch** button warn about it.
- **Following downloads use the gallery that was found.** A download from the Following tab keeps the find's own link, so an ExHentai find still downloads from ExHentai after you switch sites. ExHentai covers now load in the watch list.
- **E-Hentai search.** Searching E-Hentai on its own now pages through every result. A pasted gallery URL or ID opens that gallery. A banned tag excludes only that tag in its own namespace, so banning `female:futanari` keeps `male:futanari` galleries. Namespace shortcuts such as `f:` work in bans.
- **nHentai search.** `language:all` now means any language instead of falling back to English. An artist search whose artist can't be found falls back to a normal search instead of returning nothing. Bans in artist listings match whole tags and words, not parts of words. A new sort, **Popular — this month**, is available.
- **All sources search.** The nHentai lane now sends languages and phrase exclusions such as `-"full color"` in a form nHentai understands. In the Hitomi lane, `parody:` searches Hitomi's series. Phrase exclusions, which Hitomi can't run, now show an unsupported-query error instead of being ignored. A Hitomi link that includes the gallery's title opens that gallery.
- **Faster libraries.** Library artists and tags are saved in the database, so reopening a library, even after a restart, no longer waits for Kavita to send every series again. Saved data older than an hour is shown at once and refreshed in the background.
- **Faster repeat searches.** Hitomi gallery details are remembered for 6 hours, so repeat searches, Following checks, recommendations, and All sources send far fewer requests. Duplicate checks and Kavita connection tests also repeat less work.
- **Lighter download history.** Finished downloads show the site's small cover thumbnail instead of the full first page. Downloads from before this release, or whose thumbnail couldn't be fetched, keep showing the first page.
- **Cover cache by size.** The cover disk cache holds up to 256 MB, removing the least recently used covers first, instead of 400 files. Browsers keep covers for a day.

### Upgrade notes

- **Existing E-Hentai watches** keep running while an E-Hentai account is saved. Without one they wait, and they're checked on the next sweep after you save an account.
- **nHentai links** must be on an nHentai address. A `/g/<id>` link on another site no longer opens an nHentai gallery.
- **Library tags:** when Kavita has no metadata for a series, that series now shows no tags instead of tags filled in from its match.
- The database is updated automatically on the first start. This release doesn't change the Docker image's `Dockerfile` or runtime dependencies, so Docker installs can update from **App updates**.

## v4.4.0

H-Tosho now runs on Node.js 26 and ships a prebuilt Docker image with every release. The project now has an MIT License, a security policy, and contribution guidelines.

- **Node.js 26.** H-Tosho requires Node.js 26.13.1 or newer, the current security release of the Node.js 26 LTS line. The Docker image is built on `node:26-slim`.
- **Prebuilt Docker image.** Each release publishes `ghcr.io/hiranaka99/h-tosho` for linux/amd64, and both Compose files use it. A new install only needs `docker-compose.yml`, not a clone of the repository. To build from source instead, for example on ARM, uncomment `build: .` and run `docker compose up -d --build`.
- **License, security policy, and contributing guide.** H-Tosho is released under the MIT License. Report security problems privately as described in `SECURITY.md`. `CONTRIBUTING.md` covers setup and checks, and bug reports and feature requests use issue forms.
- **New README screenshots.** They show fictional sample series with generated covers, and `npm run screenshots` regenerates them.

### Upgrade notes

- **Source installs:** install Node.js 26.13.1 or newer first. The repository's history was rewritten when it moved, so an existing checkout can't take this update from **App updates**. Update it once by hand from the H-Tosho folder:

  ```bash
  git fetch --force --tags origin
  git checkout -B main v4.4.0
  npm ci && npm run build
  ```

  Then restart H-Tosho. Your data in `server/data` (or `HTOSHO_DATA_DIR`) is kept, and later updates work from **App updates** again.

- **Docker:** this release changes the `Dockerfile` and the Node.js version, so the image must be replaced once. Download the new [`docker-compose.yml`](https://github.com/hiranaka99/H-Tosho/blob/v4.4.0/docker-compose.yml) into your existing H-Tosho folder, re-add any library folder mounts, and run `docker compose pull && docker compose up -d`. Keeping the same folder keeps the same `h-tosho-data` volume. Don't run `docker compose down -v`.

## v4.3.3

This patch fixes the mobile header and E-Hentai download retries, and hardens downloads that belong to a merge.

- **Mobile navigation toggle on the left.** On phones the menu button now sits to the left of the H-Tosho name, and closing the drawer returns focus to it.
- **E-Hentai retries no longer fail with `ENOENT`.** A failed page request could delete the next attempt's partial file just before it was saved. Retries now wait for the earlier attempt's cleanup.
- **Safer merged downloads.** Downloads that belong to a merge, including folder-output downloads, always go through Protected Merge before they are published. If adding them to a merge fails, every download already linked to it is cancelled instead of continuing as a plain download.
- **Clearer restore status.** A metadata restore cancelled before it starts shows "Cancelled before start".

## v4.3.2

This patch makes large libraries, download queues, and metadata review more responsive.

- **Faster library and metadata workflows.** Batch and cache repeated lookups for library matches, covers, recommendations, and provider metadata. Reduce database work and prune old metadata records in batches.
- **More efficient downloads and search.** Reduce repeated provider requests and queue updates, streamline archive and merge work, and batch download progress updates in the browser.
- **More responsive screens.** Reduce background work and unnecessary updates across Home, Libraries, Tasks, Settings, and the downloader.
- **Identify cover review.** Covers already applied to Kavita are labeled as such and left out of the pending changes. Select **Apply it again** to reapply a cover.

## v4.3.1

- Fix a startup database migration crash (`no such table: main.match_updates`) when upgrading
  existing v4.1 or v4.2 installations to v4.3. Skip indexes whose target table or column has
  not been created yet so earlier index migrations succeed before later migrations create
  those tables and indexes.

## v4.3.0

- Update H-Tosho from inside the app under Settings → Account → App updates, with a sidebar
  indicator when a new release is available. Git checkouts fetch, install, rebuild, and restart
  automatically; Docker installations apply verified in-app release bundles with automatic startup
  rollback when only application code changed, and warn with copyable pull/rebuild commands
  whenever the Dockerfile, Node.js version, or server runtime dependencies require completely
  replacing the Docker image.
- Check matched series for provider updates every 7 days (configurable, or on demand).
  Each series is re-read from the exact entry it is matched to, so a new or better
  candidate never raises an alert. Changes appear under Provider updates on Home with
  Review update and Dismiss, respect protected fields, resolve after Apply & Sync, and
  are announced once on Discord.
- Mark uncensored and decensored editions of galleries you own as Better edition in
  Discover, For you, Following and Home, including decensored uploads on the same
  source and editions stated only by tags. The download review offers Download better
  edition; Following records better-edition finds for Home and Discord.
- Suggest artists to follow from your downloads and liked picks. Follow creates a named
  watch on the artist's main source; dismissed and muted artists are not suggested.
- Stream unified search results per provider as each source answers, with a Searching
  indicator for lanes still running, and use nHentai's dedicated cover image on search cards.
- Add fit-to-width and 1x–4x zoom with drag-to-pan and keyboard navigation to the gallery
  page reader, remembering the last page per gallery and preferred fit mode for the session.
  Group gallery detail tags by namespace with per-namespace colors and show live download
  progress and confirmed library copies in the modal.
- Refine Home and Following triage: keyboard shortcuts (`j`/`k`/`d`/`u`), 5 min–24 h watch
  check intervals, caught-up and filtered empty states, source-watch labels, failure chips
  and sync errors on Home, a Kavita setup card when disconnected, and larger cover previews
  in identification review.
- Optimize SPA shell ETag and Brotli/gzip caching, run database retention pruning daily in
  long-lived processes, coalesce E-Hentai image writes, parallelize download publishing,
  and add database indexes for downloads, merges, and unreviewed watched results.
- Refresh README screenshots for v4.2.0 and rewrite architecture notes by ownership area.

## v4.2.0

- Rework the Download Manager with separate queue and paginated history views, counts by
  status, and Kavita import status for completed downloads. Pause or resume the whole queue,
  retry failed downloads in bulk, and prioritize individual items.
- Make downloads more resilient with progressive retries, provider cooldowns, clearer
  quota and disk-full errors, and refreshed E-Hentai viewer links on retry. Validate
  downloaded images before creating archives and improve cleanup and recovery after shutdown.
- Improve For You recommendations using tag combinations, groups, parodies, and Kavita
  reading and rating signals. Mute tags, dismiss suggestions, and browse pages that wrap
  around. Picks skip active downloads, unreviewed Following galleries, and known library
  duplicates. Prefetch covers for each day's picks.
- Share gallery selection across Discover search and For You, keep the download destination
  next to selection actions, and let users follow supported providers from an All sources
  search using each provider's query. Recover cleanly when searches are canceled, and match
  E-Hentai tag filters and exclusions exactly.
- Improve library duplicate detection for renamed or re-annotated titles. Keep part and
  sequel markers distinct and require matching page counts for looser title matches.
- Load Kavita series when a library opens and refresh cached artist metadata in the
  background. Add database indexes, batch retention cleanup, compress larger responses,
  and reduce filesystem work and progress polling.
- Organize Settings into Kavita, Sources, Downloads, Notifications, and Account. Keep
  drafts across tabs and show save actions in a sticky bar with clearer validation.
  Preview fonts before choosing one. Montserrat and Roboto are served locally.
- Strengthen API and settings validation, bound archive and media reads, and rate-limit
  failed sign-ins. Expand server test coverage for redirects, media, and download recovery.
- Fix shared auth and download state during development hot reloads. Clean up local design
  review artifacts and update the design reference.

## v4.1.0

- Refine the Settings tab. Account and downloader tabs show a marker when they hold unsaved
  changes, with draft feedback. Kavita connection Test and Save are now separate actions, and
  a saved connection can be reverted. When the saved Discord settings differ from the draft,
  you choose explicitly between Load and Replace. Validation errors appear only on fields
  you have touched.

- Streamline Discover search and selection. The separate unified search tab is replaced by
  All sources / per-provider search scopes. The selection tray adds download-each and
  select-all-page actions, and loading, failure, hint and Following inbox states are clearer.

- Add undo and clearer review flows on Home. Rejected match candidates and reviewed following
  galleries can be undone, bulk review and waiting-count links are supported, and empty
  states, action styling and accessibility labels are refined.

- Improve the Libraries review workflow with status chips, confidence sorting and match-run
  outcome summaries. Adds a library tools menu, card preview actions, bulk unmatch and
  keyboard grid navigation, with clearer review queue labels, touch targets and contrast.

- Rework the Identify dialog from a design critique into a guided review. Reviewing a match
  now leads with what will change: Apply says exactly how many changes it will make
  ("Apply 5 changes"), fields that already match or have nothing to sync fold under
  "N fields won’t change", and protected fields sit apart with a lock and an inline Unlock
  instead of looking like fields you deselected. A match below the review threshold shows its
  score and a warning, and changing the title says it rewrites ComicInfo.xml in every chapter
  file. The covers are a compact pair at the top, the title chooser is part of the Title row,
  and the artist browser is one Back away rather than competing with the comparison. Match
  candidates show their confidence and are ranked best first, with no nested scroller. Provider
  badges now meet text contrast in both themes, the provider filters report their selected
  state, and closing the dialog returns focus to the button that opened it.

- Rework the Tasks tab from a design critique. Stopping a task now takes an inline
  confirmation that says what is kept, and opening Details no longer focuses a
  destructive action. Rows lead with the action, use a type glyph instead of an empty
  cover, and show clean completions as a quiet check. Failed tasks open on a plain-language
  explanation with the next step (including a Retry-After countdown), with the raw error
  under Error details. Status is now tabs with counts (All, Active, Needs attention,
  Finished) that open on Needs attention when something needs it, and the sidebar says
  "Needs attention" with the same count. From 1280px wide, Details is a non-modal side
  panel with progress, an estimate, a freshness stamp and open, following logs for running
  tasks; arrow keys move between tasks, and rows stay put while the pointer is over the list.

## v4.0.1

- Normalize leading artist/circle credits in unified search, including arbitrary
  aliases, `[Circle (Artist)]`, nested brackets and stacked credits, independently
  of artist spelling or search query. Preserve original source titles, meaningful
  chapter/color/language labels, and artist/page-count/censorship-edition checks.

## v4.0.0

- Stabilize release tests by allowing filesystem work to finish before advancing
  mock clocks, correcting Kavita title/ownership fixtures, and tolerating browser
  coordinate rounding while retaining the 44px control-height check.

- Improve unified-search title grouping by recognizing author/event prefixes
  and language/digital labels. Keep unmarked, censored, and uncensored/decensored
  editions in separate groups, retaining original titles and chapter/color differences.

- Add native E-Hentai/ExHentai tag autocomplete and shared-filter suggestions
  in unified search, with keyboard selection and caret-aware term replacement.

- Route nHentai artist-only searches and artist-page URLs through exact artist
  tag listings, preserving language, banned tags, sorting, and filtered pagination.

- Default E-Hentai/ExHentai searches to English, prefer English on multilingual
  results, and exclude known language mismatches. Explicit language filters still apply.

- Limit E-Hentai/ExHentai search results to Doujinshi, Manga, and Artist CG,
  including unified searches and subsequent result pages.

- Fix E-Hentai/ExHentai gallery details, sprite thumbnail links, and paginated
  image lists. Resolve the primary viewer image and its approved H@H port for
  previews. Quote artist queries and generated tag links so artist searches work.

- Fix E-Hentai/ExHentai searches against the current compact list markup,
  gallery tokens, continuation links, and JSON metadata API. Apply language
  filters with native tags and allow covers from the current ehgt.org CDN.

- Add E-Hentai/ExHentai as a third doujinshi source, backed by an account saved
  in Settings → Downloader. The account's cookies are encrypted at rest
  (AES-256-GCM) and never sent to the browser; search, previews, and downloads
  use the saved site (E-Hentai or ExHentai) behind a bounded request gate.
  Download origin is frozen at enqueue time in the queue, so queue, resume,
  merge, and duplicate identity stay correct across account and site switches.

- Add a **Unified search** tab to Discover, immediately after **Search**, that
  runs one query across Hitomi.la, nHentai, and E-Hentai/ExHentai concurrently.
  A shared syntax (artist/group/parody/character/language filters, quoted
  phrases, `-` exclusions, keywords) compiles per provider; filters a source
  does not support are reported on its status chip without failing the search.
  Repeated editions — same title, first artist, language, and page count —
  group into one entry listing every real source, with provenance on the card
  and an **Available from** choice in the details view that re-targets preview,
  source link, and download. Pages deliver 25 unique entries with replayable
  cursors, an exact unique total when every applicable source is exhausted,
  and per-source partial failure with a one-time scoped retry that re-fetches
  only the failed lane. Saving a different E-Hentai account or changing
  downloader settings invalidates in-flight sessions.

- Add Following names/folders, revision-safe editing and reordering, pause/resume,
  inherited or custom cadence, and compact icon actions. Persist bounded due-work
  scheduling and recheck watch identity/preferences after provider responses.
  Paused checks retain in-app discoveries without Discord or resuming the watch;
  global automatic-off overrides custom intervals. Folder filters precede gallery
  deduplication; removed-watch provenance and shared review history remain readable.
  Migration 10 reconciles legacy duplicate watches without discarding discoveries.
  Save completion preserves another watch's open draft, folder changes clear
  stale exact-watch filters, and named search controls expose their visible
  names to assistive technology.

- Simplify Following notifications to direct, deduplicated Discord sends or in-app
  finds. Remove the delivery log, recovery queue, daily digest, and digest settings.
  Retain Discord credentials, watch preferences, discoveries, and normal Task history;
  archive existing delivery outcome totals on their Tasks before retiring storage.

- Enforce title protection across library, path-only and gallery merge publication,
  preserve source/target policy unions through regrouping/restart, and require real
  preflight/unlock review in merge dialogs. Direct ComicInfo authoring remains allowed,
  shows protection status and preserves policies. Retain durable move/identity evidence
  for interrupted merges without claiming whole-merge undo. Verify the observed renamed
  title and prepare every required unmatch cover backup before any cleanup write.

- Add opt-in series/volume-cover history and supported-API restoration, retaining
  original bytes, available native locks, indexed volume identity and authenticated
  Current / Saved image comparisons. Require explicit resize/re-encoding consent:
  Kavita's output is journaled, not advertised as byte-exact. Unreadable volume locks
  require explicit Locked/Unlocked choice; API acknowledgement stays separate from
  independent flag verification. Configure `HTOSHO_COVER_HISTORY_LIMIT_MIB` for bounded
  capture, reserved readback, deduplication and retention of preview/approved assets.

- Add exact selective scalar/list restoration from Metadata history, with
  Current → Restore to previews, explicit review, protection-aware field selection,
  optional recorded native-lock restoration, and linked restore Tasks/history.
- Keep restore warnings readable in both themes and disable provider Apply & Sync
  and Unmatch while Metadata history is open.
- Persist idempotent approved restore plans and pin their source snapshots through
  queue delays. Recheck selected values, policy, connection and target identity at
  execution; retain partial/interrupted outcomes and require fresh review instead
  of blind retry. Unsupported exact values and absent/unverified images stay unavailable.
- Add paired title restoration and selected ComicInfo.xml field restoration,
  with explicit full-document replacement/removal, allowed-root/index checks,
  complete-file/content fingerprints, durable file checkpoints and verified
  archive counts in Tasks. Keep unrelated XML and ZIP metadata intact, preserve
  current sort/localized names and native flags, and block stale or incomplete
  file sets. Older archive snapshots without content identity remain browseable.

## v3.5.3

- Run one matching scan for galleries downloaded as a new merged series, after
  every chapter has settled. Register the selected galleries together and scan
  the shared series folder so quick downloads cannot start premature checks.
- Show Hitomi group/circle names in gallery details and keep their group search
  links working, including `shirukke no ooi zakuro`.

## v3.5.2

- Include AniList one-shots and alternate titles in metadata searches, fixing
  missed candidates such as `Warui Ko to no Bukiyou de Ecchi na Kyoudou Seikatsu`.

- Use short temporary names when rewriting CBZ metadata so valid long archive
  names do not exceed filesystem limits during Apply & Sync. Preserve atomic
  replacement and report genuine path-length errors separately from mount errors.
- Accept MyAnimeList name searches that redirect directly to a single artist's
  profile, fixing the “unrecognized artist page” error for queries such as
  `kirin kakeru`.

## v3.5.1

- Replace the discontinued Jikan public API with direct MyAnimeList artist-page
  browsing. Keep artist search, people URLs, cached covers, and pagination working
  without another service. Retry transient failures and show actionable connection
  errors instead of a bare “fetch failed” message.

## v3.5.0

- Add MyAnimeList artist browsing through Jikan, including people URLs, cached
  cover tiles, and the existing official MAL metadata review before applying.
- Include adult titles and alternate titles in MyAnimeList searches; use its
  Client ID header, official media types, author fields, and publishing status.

## v3.4.1

- Pace AniList requests across scans, metadata review, and artist browsing, and
  honor full rate-limit cooldowns before retrying HTTP 429 or GraphQL rate-limit
  responses. Keep scans cancellable while waiting and preserve genuine errors
  after bounded retries.

## v3.4.0

- Import completed downloads into Kavita and discover metadata candidates in
  background jobs for review on Home. Match only the imported galleries, keep
  existing dismissals, and surface indexing/provider failures in Jobs without
  failing completed downloads or automatically applying metadata.
- Keep the daily match-discovery timer active when watched-search polling starts.
- Start provider search when returning from a Home match review to the match
  list, fixing a disabled search that left the dialog stuck on its loading state.

## v3.3.2

- Remove the duplicate jump-to-page input and Go button from pagination, keeping
  Previous, numbered pages, and Next.

## v3.3.1

- Show artist works as a responsive cover grid in matching dialogs, with larger
  complete covers and compact title, type, and year captions.
- Keep the Back to matches button at its intended height when the grid scrolls.

## v3.3.0

- Browse artists’ works from matching dialogs, separated into AniList and MangaDex
  tabs. Search saved artist names or paste a provider artist URL, page through
  works, and review a selection in the existing metadata comparison before syncing.
- Use AniList’s documented GraphQL endpoint for metadata and artist requests.
- Bound MyAnimeList search keywords to its accepted length, avoiding HTTP 400
  `invalid q` warnings for long gallery titles and too-short search terms.
  Keep the original title for match confidence scoring and report genuine
  provider failures normally.
- Keep the Home matching and saved-search panels at equal heights on desktop.

## v3.2.0

- Add Home as the default page and the first sidebar item, with shared daily
  recommendations, unreviewed saved-search finds, and recent match/download activity.
- Discover metadata candidates for unmatched Kavita galleries in a daily background
  scan or with Scan now. Review candidates before applying metadata; No match found
  remembers rejected candidates while allowing different candidates to appear later.

## v3.1.2

- Keep Unmatch cover resets within the current matching cycle and reset only
  volume covers H-Tosho applied, preserving unrelated custom covers.
- Keep matches, approvals, sync history, library overrides, and library jobs
  separate for each Kavita server address; restore them when switching back.
  Finish active library work before changing servers.
- Abort active download transfers and retry waits on Cancel so queue slots
  are freed promptly.
- Accept Hitomi reader and gallery URLs in direct lookup and paged search,
  including title slugs, query strings, and reader page fragments.

## v3.1.1

- Fix MangaDex covers failing to load when the image proxy's browser
  User-Agent triggers MangaDex's bot challenge.

## v3.1.0

- Rename the destination series while merging galleries from Search,
  Recommended, or Watched. Review the proposed name before queueing; the
  merge updates existing and incoming archive metadata and Kavita together.
- Add gallery selection and both merge actions to Recommended, using the
  same desktop shortlist and mobile action tray as Search and Watched.
- Apply the chosen library merge name independently of a custom target folder,
  and prefer the exact mapped destination when folders share a name.
- Clarify the resulting series name for new merged downloads, validate name
  drafts, and lock library merge inputs while the job is being queued.
- Preserve rename drafts after queue errors and reuse completed downloads when
  retrying a failed merge or Kavita name update.

## v3.0.0

- Split large API, background-job, downloader, recommendation, and frontend
  modules into focused components with documented ownership.
- Share metadata preview/application rules and use one automatic/manual sync
  flow, with transactional match and history updates.
- Validate typed job commands at the queue boundary, keep immutable commands
  separate from execution checkpoints, and preserve legacy history without
  writing during reads.
- Coordinate overlapping series, archive, download, merge, and deletion work;
  make pending ownership cancellable and use unique archive staging files.
- Persist download retry deadlines and explicit lifecycle/error state, recover
  interrupted work, and order progress snapshots by attempt and revision.
- Serialize recommendation changes and share eligibility/replacement policy
  across dismissal, feedback, and undo.
- Bootstrap SQLite from the declared schema and apply numbered transactional
  migrations that preserve existing data and job checkpoints.
- Extract downloader search/selection models and focused UI components; observe
  only relevant download progress and remove unused code.
- Copy shared server contracts before compiling the frontend in Docker.
- Verify 429 server tests, 37 frontend tests, 32 desktop/mobile browser checks,
  and isolated production/Docker startup, archive, SQLite, and restart checks.

Existing installations upgrade their SQLite data automatically. Keep the
existing data directory or Docker volume when updating. Node.js 22.22 or newer
remains required.

## v2.14.0

- Load daily recommendations when the app opens, keep picks stable through
  navigation, downloads, reconnects, metadata updates, and preference changes,
  and persist empty daily sets. Refresh picks remains an explicit action.
- Restore the last Downloader tab when returning from Libraries or other pages,
  while allowing explicit search and download links to choose their own tabs.
- Search Libraries by saved tags as well as series titles and artists. Use
  `tag:` to restrict matches to tags, with cached Kavita metadata and stored
  match tags as a fallback when metadata cannot be read.

## v2.13.0

- Translate the active query on every provider switch, preserving exclusions,
  quoted names, namespace aliases, and shared sorts. Explain unsupported filters
  before searching, restore exact queries on unchanged round trips, and apply
  the same translation to watched-query drafts.
- Align nHentai search with the official API and website: default to English,
  preserve quoted phrases and scoped/range/date filters, scope autocomplete,
  and browse native pages beyond 250 matches while retaining selections.
- Match Hitomi's exclusion, OR, namespace ranking, sort directives, and scoped
  autocomplete while retaining the English default and image-set exclusion.
  Add monthly popularity, published-date, and random sort controls; refresh
  keyword index versions and share concurrent CDN-routing requests.
- Page Hitomi search across the full matching catalog, fetching 25 galleries
  at a time and retaining selections across pages instead of stopping at 1000.
- Keep Watched Inbox and History, and place Dismiss beside each gallery's
  download action. Dismissed galleries remain in History and can return to Inbox.
- Enlarge the watched-query field, share Search's tag/artist autocomplete with
  watched queries, and remove explanatory text from the Watched tab.
- Polish Watched control alignment, saved-query hierarchy, and filter spacing;
  keep removal confirmations open while pending and after failed requests.
- Animate watched-search expansion, review feedback, and saved-list changes;
  preserve keyboard access, autocomplete, and reduced-motion preferences.
- Defer rendering collapsed watch lists and latest finds, poll status less often
  while idle, and batch animation layout measurements.

## v2.12.1

- Update all direct dependencies to current stable releases, including React 19,
  React Router 8, Vite 8, and Hono's Node adapter 2. Require Node.js 22.22 or newer.
- Migrate routing to the consolidated React Router package and resolve shared
  React runtime and type definitions consistently across frontend libraries.
- Generate Brotli/gzip assets at build time and cache content-hashed assets for
  faster loading and repeat visits, while revalidating the frontend shell.
- Return 404 for missing built assets instead of serving the frontend HTML.
- Add HTTP adapter, Tailwind 4 class-merging, and desktop/mobile browser checks
  covering login, navigation, themes, settings drafts, and download streaming.
- Exclude local dependencies, runtime data, downloads, and credentials from
  Docker build contexts. Verify Docker builds, Linux tests, and persisted state
  after container restarts.

## v2.12.0

- Search pipe-separated title variants during metadata matching, including
  Houkai Kazoku | Dysfunctional Family's MangaDex alternate title.
- Stop Discord notifications for manual metadata matches through Apply & Sync;
  preserve job results, warnings, history, and automatic-match notifications.

## v2.11.0

- Preserve remaining Recommended picks and their order after downloads; apply
  updated preferences when picks are explicitly refreshed.
- Make Watched an inbox and persistent discovery history, with saved review
  state, watch/source filters, paginated results, and individual/bulk review.
- Keep watch controls above discoveries and disclose saved-search management.
  Show queued/running/completed/failed check outcomes and link to the job.
- Separate each watch's latest check outcome from its retained finds; report
  failed attempts and refresh discoveries when a check finishes.
- Preserve artist/language metadata without extra gallery requests, keep history
  when a watch is removed, and rename bulk entry to Select galleries.

## v2.10.1

- Only interrupt downloads and merge downloads when duplicate matches are found.
  Incomplete library metadata alone no longer opens a confirmation dialog.

## v2.10.0

### Cross-source duplicate detection

- Show library matches on Search, Recommended, and Watched cards before download.
  Recognize merged chapters by their original titles, ComicInfo source links,
  and preserved gallery IDs in filenames, independently of the renamed series
  or cleared queue history. Exact matches show In library; metadata matches
  offer Review duplicate.
- Review matching Hitomi/nHentai galleries against owned or active downloads and
  local CBZ metadata before single downloads or either merge workflow starts.
- Compare normalized titles and alternate titles with shared artists; distinguish
  known language and page-count differences. Show matching sources, file paths,
  and evidence, with Cancel and a per-gallery Download anyway choice.
- Persist detection metadata independently of download history, reuse fresh
  provider metadata, cache archive reads, and report incomplete local coverage.
  Learn library roots through normal browsing without requiring live Kavita
  requests while downloading.
- Enforce duplicate review at download enqueue and merge execution, including
  concurrent requests, while preserving merge drafts and cancellation ownership.


### ComicInfo editor

- Edit ComicInfo through grouped metadata fields; remove the Raw XML view and
  mode switch while preserving nested metadata and attributes.
- Confirm before discarding unsaved drafts across opened archives; warn before
  leaving the browser page with unsaved edits or an in-flight save request.
- Keep the archive name and Queue save action visible while scrolling. Group
  fields by task, distinguish language name from language code, and show changed
  fields with text as well as color.
- Remove panel subtitles and explanatory field copy; retain labels, save status,
  errors, and discard warnings.
- Increase the editor's height on larger screens while keeping viewport-safe
  margins on phones and shorter displays.
- Distinguish queued saves from completed archive writes with a persistent job
  reference. Preserve edits made while a save request is in flight.

### Libraries motion

- Keep visible series spatially connected through sorting, filtering, and merge
  selection changes. Reveal additions to the selected-series shortlist and draw
  the selection check without adding per-card page-load delays.
- Cancel interrupted transitions, stop motion in hidden tabs, and respect reduced
  motion preferences. Keep cover hover movement limited to precise pointers.

### Downloader motion

- Animate gallery-result and merge-shortlist changes with bounded continuity
  transitions. Reuse the queue motion lifecycle and remove per-card load delays.
- Keep hidden shortlist copies out of animations, cancel interrupted movement,
  honor reduced motion, and reserve cover hover movement for precise pointers.


### Browsing and previews

- Streamline Search, Recommended, Watched, Downloads, and Libraries with more
  consistent actions, selection controls, responsive layouts, and concise copy.
- Share the page-preview viewer between downloaded series and gallery previews.
  Add image loading and retry states, preserve keyboard navigation, and prefetch
  adjacent pages after the current image loads while respecting data-saving
  connections.
- Cache library filtering and sorting, use indexed queue lookups, and reduce
  unnecessary card updates during download polling.
- Animate sidebar navigation and settings tabs, respecting reduced motion and
  keeping mobile navigation focus accessible.

### Upgrading

Update and rebuild with your existing data volume and library mounts. For Docker,
run `docker compose up -d --build`. Existing settings, metadata, and download
history remain. Open Libraries once to refresh known library folders; local
archive metadata is indexed when checking gallery ownership and duplicates.

## v2.9.0

### Downloader and selection

- Keep selected galleries in a shared shortlist with cover thumbnails, titles,
  individual removal, and clear-all actions. Keep merge actions within reach on
  mobile without covering focused content.
- Make library selection explicit with checkboxes, selected-card styling, and
  a removable list of selected series.

### Merge into an existing series

- Review incoming galleries and existing chapter numbers in one dialog. Keep
  chapter edits as drafts until Queue merge; support positive decimal chapter
  numbers and flag conflicting numbers without rejecting untouched legacy data.
- Include missing gallery downloads in the merge job, use CBZ output regardless
  of the normal download format, and reuse available archives or active downloads.
- Wait for all galleries before moving archives or applying existing chapter
  edits. Defer merge-owned download scans until the final series is ready.
- Preserve download checkpoints across job retries, update download history when
  archives move, and keep independently started downloads separate from merge
  cancellation. Reject invalid download plans before queueing work.

### Upgrading

Update and rebuild with your existing data volume and library mounts. For Docker,
run `docker compose up -d --build`. The merge-download ownership column is added
automatically; existing settings and download history remain.

## v2.8.0

### Libraries

- Open existing matches directly in field-by-field review. Add a review queue
  position, Skip to next, and Apply & next without bypassing field selection.
- Keep comparison actions and selected-field counts visible while scrolling.
  Disclose library actions and mobile sorting/merge selection; place page
  previews to the right of the artist and remove the Identify series label.
- Remove the leading context-menu divider, including for series without artists.
- Show failure reasons, distinguish empty libraries from filtered results, and
  report unmatched and failed counts separately. Preserve browsing position
  when closing metadata review.
- Remove alignment status, its API fields, computations, and stored flag.
  Upgrade existing databases without removing matches or explicit approvals.
- Add left/right click navigation to Libraries and Downloader page previews.
  Keep arrow keys and page controls, and stop at the first and last page.

### Recommendations

- Replenish cached candidates when artist/work diversity or provider exclusions
  leave too few usable picks, before falling back to previously shown galleries.
- Exclude visible galleries from popular reserves so dismissals can replace
  every displayed pick without repeating cards or performing new searches.

### Jobs

- Enlarge cover thumbnails in the activity list and detail drawer, and adapt
  action wrapping for narrower screens.
- Simplify Libraries and Downloader pagination by removing the jump input.

### Upgrading

Update and rebuild with your existing data volume and library mounts. For Docker,
run `docker compose up -d --build`. The retired alignment column is removed
automatically; saved matches, explicit approvals, settings, and history remain.

## v2.7.0

### Jobs

- Reduce activity rows to a cover, target, action and timing, status, and Details.
  Remove repeated explanations and result summaries; show brief batch outcomes
  and failure guidance only when they add useful information.
- Add Kavita cover thumbnails to job rows and the detail drawer, with batch
  counts and fallbacks for unavailable covers. Keep images stable during polling.
- Move recorded results, affected series, timing, logs, technical data, and
  individual history cleanup into Details. Keep retry and cancel available in
  the list; open logs automatically for failed jobs.
- Consolidate status counts into one filter and disclose the job-type filter.
  Search still includes affected series names, outcomes, and errors.
- Preserve series and library names in job history, including bulk targets and
  targets renamed or deleted by a job. Recover older explicit targets from local
  history when available; identify unknown names clearly.
- Include completed and cancelled jobs in Finished. Flag completed batches with
  failed items as needing attention and announce status changes to assistive
  technology.

### Settings

- Add field-specific validation and instructions for connection URLs, account
  credentials, folder mappings, schedules, and download performance settings.
- Mark tabs containing unsaved changes and show save feedback beside section
  actions. Preserve settings drafts during tab changes.
- Clarify that provider connection tests use saved credentials, prevent tests
  while changes are unsaved, and explain connection failures and recovery.
- Keep download destination and format prominent; move performance controls
  and the optional nHentai API key into Advanced.

### Motion and Downloader

- Smooth mobile navigation opening and closing, keep closed navigation inert,
  and restore keyboard focus to the menu button after closing.
- Add toast exit motion and pause countdowns while hovered, focused, or the
  browser tab is hidden.
- Use short page transitions, smooth selection indicators and progress updates,
  and show indeterminate progress when item counts are unknown.
- Add download queue continuity and selection feedback, with reduced-motion
  alternatives and paused animations in hidden navigation or browser tabs.
- Remove the dark overlay when hovering over Downloader covers.

### Reliability

- Honor cancellation during ComicInfo chapter verification, allow deferred Kavita
  scans to run before retrying, and fail verification timeouts instead of reporting
  success over stale chapter numbers.
- Preserve Kavita's series name during chapter-only ComicInfo edits and report
  chapter lookup errors instead of repeatedly rescanning an unavailable series.
- Report conflicting Kavita chapter entries for a renumbered archive instead of
  repeatedly scanning or reporting success based on the first matching entry.
- Fix Windows development startup hanging under `concurrently` by using Node's
  native file watcher with the `tsx` loader for the API server.

### Upgrading

Update the source checkout and rebuild your deployment. For Docker installations,
run `docker compose up -d --build` with your existing data volume and library mounts.

## v2.6.0

### Libraries and metadata review

- Default library sorting to **Date added**, newest first, while retaining the
  other sorting choices and session persistence.
- Route metadata updates through field-by-field review. Show current metadata
  loading and retry states before enabling Apply & Sync, and preserve the
  selected provider, result position and focus when returning to matches.
- Simplify Identify to one current-match summary and one Review changes action.
  Remove its history section and duplicate auto-match messages; keep manual URL
  matching and provider diagnostics behind disclosures.
- Clarify metadata groups on mobile and show queued, running, completed or failed
  library jobs with a direct link to Jobs. Prevent repeat clicks while queuing.
- Restructure the series card action menu into groups — view pages, find more by
  the same artist on Hitomi.la or nHentai, manage the series (ComicInfo.xml and
  matching), and destructive actions. Dividers separate the groups and
  **Delete files** now carries the danger color.

### Downloader

- Show the download destination and output format before queuing. Offer
  **Set output folder** when setup is missing; block unconfigured downloads in
  both the interface and API. Merged downloads require configured CBZ output.
- Preserve each source's exact search, unfinished input and sort when switching
  providers, including existing session caches. Stop silently translating or
  dropping search filters.
- Place gallery metadata directly below its title and keep tags expanded.
  Preserve the desktop preview/details split, with a visible mobile Download
  footer. Align Close and Download with the save path where space allows.
- Consolidate recommendation feedback into one control, including gallery
  dismissal and Undo, so download status stays readable. Remove redundant help
  copy from the feedback dialog.
- Explain common download failures with recovery steps and optional technical
  details. Add independent retries for gallery details and preview pages.

### Repository maintenance

- Add durable product and design documentation. Exclude local Impeccable state,
  caches, critique reports and QA previews from version control, and remove
  completed temporary QA artifacts.

### Upgrading

Update the source checkout and rebuild your deployment. For Docker installations,
run `docker compose up -d --build` with your existing data volume and library mounts.

## v2.5.0

### Watched searches

- Suppress watched-search notifications for results whose upload date is older
  than fourteen days. Provider index hiccups (e.g. hitomi.la serving a
  mid-rebuild search window) can push old galleries back into the result list;
  those are now remembered as seen without pinging Discord or the Recently
  added feed. Results without an upload date are unaffected, and each
  suppression is logged with the watch's query.
- Discord notification counts include only eligible new galleries, matching
  the listed results and the Recently added feed.

### Interface

- Show the running app version under the H-Tosho brand in the sidebar and
  mobile header. The server serves its own package version, so the label
  always matches the deployment.
- Libraries page: sort the series list by **Date added** (newest first) in
  addition to the default A–Z order. The date is Kavita's series creation
  date; series without one sort last. The choice persists for the session.

### Documentation

- Rewrite the README around installation, first setup, library management,
  downloading, and troubleshooting, with desktop and mobile screenshots using
  real manga cover art and credited sources.

### Upgrading

Update the source checkout and rebuild your deployment. For Docker installations,
run `docker compose up -d --build` with your existing data volume and library mounts.

## v2.4.0

### Recommendation controls

- Move Recommendation feedback into a compact **Feedback** button beside
  **Refresh picks**, with saved likes and artist mutes in a dialog.
- Remove gallery snoozing from the interface and API. Existing saved snoozes
  no longer hide galleries; saved likes and artist mutes remain intact.
- Explain that **More like this** favors a gallery's artists and tags after
  refreshing picks, while **Mute** immediately hides recommendations listing
  that artist until unmuted.
- Remove automatic Kavita library ownership scans, the **Check library** bar,
  library-match labels, and download blocking based on Kavita ownership.
- Use thumbs down to dismiss galleries manually, with persistent dismissals
  and Undo. Selected libraries still inform recommendation preferences, and
  H-Tosho still tracks its own completed downloads and prevents queue duplicates.

### Focus appearance

- Merge the focused field border and outline into one visible indicator,
  fixing the double outline on the sign-in screen.

### Upgrading

Update the source checkout and rebuild your deployment. For Docker installations,
run `docker compose up -d --build` with your existing data volume and library mounts.

## v2.3.0

### Appearance and interaction

- Refine the familiar layout with softer corners, subtle shadows, clearer focus
  states, and larger page headings while retaining the Sakura pink and plum themes.
- Add hover and press feedback to buttons and selection controls, sliding tab
  indicators, and smooth content transitions in Settings, Downloader, and Libraries.
- Respect reduced-motion preferences, including when they change during an animation.
- Keep Settings forms mounted across tab changes so unsaved drafts remain intact.

### Library switching

- Update only the series content when switching libraries, keeping the header,
  library controls, search focus, and filters in place.
- Preserve each library's pagination and cached results, including when navigating
  Back and Forward. Clear selected series and close the merge dialog on library changes.

### Upgrading

Update the source checkout and rebuild your deployment. For Docker installations,
run `docker compose up -d --build` with your existing data volume and library mounts.

## v2.2.0

### Sakura branding and appearance

- Use the Sakura Torii Under a Glowing Moon artwork as the app icon in the
  desktop sidebar, mobile header, sign-in screen, browser tab, and touch icon.
- Refresh both light and dark themes with sakura pink accents, blush surfaces,
  and plum neutrals, including buttons, navigation, focus outlines, and loading
  placeholders. Main text and button labels retain at least 4.5:1 contrast.
- Version icon URLs so browsers refresh cached artwork after upgrading.

### Upgrading

Update the source checkout and rebuild your deployment. For Docker installations,
run `docker compose up -d --build` with your existing data volume and library mounts.

## v2.1.3

### Page-count pills

- Display page counts as compact pills such as `24p`, matching Recommended,
  across library cards and watched items, including on mobile.
- Place library pills at the bottom-right of covers to keep the action menu clear.
- Share the pill component across library, search, recommended, and watched views,
  with full page-count labels for accessibility and tooltips.

## v2.1.2

### Library and watched items

- Display page counts on library cards, watched gallery feed cards, and expanded
  watched search results when available.
- Preserve provider page counts when saving new watched results. Existing
  databases gain the page-count column automatically on startup; entries without
  saved counts remain readable and omit the count.

## v2.1.1

### Downloads

- Fix re-downloads and retries on Windows when replacing an existing CBZ archive
  or gallery image. Existing output is moved aside during publishing and restored
  if the replacement cannot be completed.

## v2.1.0

H-Tosho 2.1 adds actionable job failures, library-aware duplicate detection,
and persistent recommendation feedback.

### Jobs and recovery

- Explain recognized failures and link directly to the relevant series, title
  editor, library folder mappings, Kavita connection, or provider settings.
- Support series and settings deep links, including on mobile.
- Clear individual failed jobs or all failed jobs with confirmation. Clearing
  removes job history and logs without changing media or retrying work.

### Library-aware duplicate detection

- Check all Kavita libraries for ownership, independently of recommendation
  library selections and the sampled taste profile.
- Match recognized provider links and gallery IDs embedded in folder names.
  Use metadata only when title, artist set, page count, and language all agree;
  similar titles alone do not count as duplicates.
- Hide owned galleries from recommendations, show library links on owned search
  results and gallery details, and block duplicate downloads on the server.
- Add ownership-check progress, connection warnings, and a manual Check library
  action. Complete results are cached for ten minutes and invalidated after
  relevant changes. When configured Kavita checks are incomplete, new downloads
  wait for a successful ownership check; downloads without Kavita remain supported.

### Recommendation feedback

- Add More like this to influence the next refreshed picks without marking a
  gallery owned.
- Mute individual artists or snooze a gallery for seven or thirty days.
- Persist feedback across reloads and provide controls to undo preferences,
  unmute artists, and end snoozes early. Snoozes expire automatically.
- Apply mutes and snoozes to fresh picks, cached cards, replacements, and history.

### Validation and upgrading

The server regression suite passes all 289 tests. Production builds and desktop
and mobile browser checks also pass.

Back up your app data, update the source checkout, and rebuild your deployment.
For Docker installations, run `docker compose up -d --build`. Keep your existing
data volume and library mounts; no manual database migration is required.

## v2.0.0

H-Tosho 2.0 brings a streamlined blue/navy interface, better recommendations,
safer downloads, and clearer activity and settings workflows.

### Interface

- Refresh dark and light themes with coordinated blue accents, cool surfaces,
  consistent controls, and improved keyboard focus and mobile layouts.
- Simplify Libraries to a tile-only view with artist names, a compact toolbar,
  and selection controls alongside filters. Hide empty review counts and remove
  redundant management, selection, and helper controls.
- Simplify Recommended cards and their toolbar: remove source badges, tags, and
  recommendation-reason text; use an icon-only dismiss action and a full-width
  download action beside it. Choose contributing libraries directly in the toolbar.

### Recommendations

- Improve ranking with common-tag downweighting and softer tag/series diversity
  penalties, while preventing repeated artists and reliably identified editions.
- Separate dismissed galleries from ownership, support Undo, and retain downloaded
  ownership after queue history is cleared.
- Apply current exclusions to fresh picks, cached cards, replacements, and history.
- Reuse bounded candidate pools and sample Kavita libraries evenly, updating
  recommendation signals after metadata changes.

### Downloads, jobs, and settings

- Stage downloads before publishing so cancellation preserves existing output
  and failed CBZ replacements leave the previous archive intact. Cancellation is
  unavailable once publishing begins.
- Synchronize deleted download entries and cleared completed history across clients.
- Improve Jobs with status filters, progress and result details, filterable logs,
  retry/cancel actions, and sidebar activity shortcuts.
- Preserve settings drafts in memory and offer Save & leave, Discard, or Stay
  when navigating away. Sensitive draft values are not persisted to browser storage.

### Upgrading

Back up your app data, update the source checkout, and rebuild your deployment.
For Docker installations, run `docker compose up -d --build`. Keep your existing
data volume and library mounts; database additions are applied on startup.

Custom API clients should replace `POST /api/recommendations/owned` with
`POST /api/recommendations/dismiss` for recommendation feedback. Undo is available
through `POST /api/recommendations/undo-dismiss`. Existing owned-gallery records
remain owned; dismissing a gallery no longer changes ownership.
