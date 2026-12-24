# H-Tosho user guide

A detailed reference for H-Tosho's features. For installation and first setup,
see the [README](../README.md).

## Choose whether to use doujinshi features

After you create your account, H-Tosho asks whether to show adult content
from gallery sites. Choose **Turn on** or **Keep off**. If you leave before
answering, the question returns when you sign in. Upgrading an installation
that already has an account keeps the features on and skips the question.

Change your answer under **Settings → Sources → Doujinshi features**.
Until you turn them on, H-Tosho skips background recommendations, cover
preloading, Following checks, checks of earlier downloads and Better Edition
Searches. Matching your
Kavita series against AniList, MangaDex or MyAnimeList works either way.

With the features off, Home shows matches, provider updates and recent
library activity. Discover, gallery accounts and the Downloads tab in
Settings are hidden. Old Discover links take you to an explanation with
a link to the switch. The server also refuses gallery requests.

Turning the features off keeps your files, history and follows. Downloads
already running finish. Queued downloads wait. Turning the features back on
resumes the queue and background checks without restarting H-Tosho.

## Use your library

Opening another page from the navigation menu takes you to the top of that
page. Use your browser's **Back** and **Forward** buttons to return to the
spot where you left each page.

### Identify a series and review the changes

1. Open **Libraries**, choose a library, and click a series cover or title to
   identify it or review metadata. **Preview pages**, to the right of the artist,
   opens the book separately.
   In library and Discover previews, click the right half of the page to go
   forward or the left half to go back. Arrow keys and page controls also work.
2. Existing matches open directly in the comparison. Use **Back to matches**
   to select another candidate.
3. Uncheck any fields you want to keep, and choose a title if alternatives are
   offered.
4. Choose **Apply & Sync**. H-Tosho applies your selection in the background;
   **Tasks** shows its progress and any warnings.

If H-Tosho can’t queue the sync, dismiss the error message to keep reviewing
with your field choices intact. Clicking outside the review closes it.

![Dark-theme metadata preview for the sample series Moonlit Courier, showing current and proposed fields, cover art, and apply controls](screenshots/metadata-preview.png)

_Review the title, description, creators, tags, and cover before applying them.
This preview uses sample metadata and generated cover art._

Home and Identify label each candidate with its type. By default, **Library
tools → Content type** is **Automatic**, which follows Kavita's library type.
If you keep light novels in a Book library, choose **Light novels** there.
Background matching and Identify then search only for novels and skip MangaDex
because it has none. Identify and the Task log explain the skip. Choose **Manga**
to rank a manga ahead of an equally good novel.

Changing the type clears old suggestions for that library. The next search
uses the new type. Existing matches stay as they are. Series without CBZ files keep their titles.

To pick an entry of either type in any library, paste the series' AniList,
MangaDex, or MyAnimeList URL under **Use a provider URL** and choose **Load**.
Provider search diagnostics are expandable below the matches. Sync progress
and warnings are available in **Tasks**. Once you have reviewed a failed task
or one that completed with warnings, choose **Dismiss** on its row or in its
details to clear it from **Needs attention**; it stays under **Finished** and
**All** with its result and logs. Its details show when it was dismissed;
choose **Restore to Needs attention** there to bring it back.
Use **Back to matches** to compare another candidate; your provider filter and
list position are preserved. Applying stays disabled until both current and
proposed metadata are available. Failed requests offer a retry.
The comparison footer keeps the selected-field count and apply action visible
while you scroll. A match records identification, not whether metadata is up to
date; the retired alignment status is no longer calculated or stored.

The match's link is added to the web links the series already has in Kavita.
When you change the match, its new link replaces the old one. Unmatch removes
only the match's link.

Applied series and volume covers are locked in Kavita so later scans keep them.
In the metadata comparison, expand **Protected from H-Tosho sync** to protect
individual fields across future provider updates. Changes save immediately.
A new title is also written into the `.cbz` files Kavita records for the series.
Other files in the same folder, such as another series' or ones Kavita hasn't
scanned yet, keep theirs, and the Task log says how many. If Kavita lists none
of the folder's files under the series, the title is not changed.
Protected titles also skip CBZ title rewrites; cover protection includes volume
covers. Unmatch retains protected values. Unlock a field before syncing it;
deliberate edits in the ComicInfo editor remain allowed. When protection keeps a
field the sync would otherwise have written, the task summary lists it under
**Kept protected**. That is the outcome you asked for, so it is not a warning and
the task does not need attention.

Merge dialogs load **Current protection** for indexed source and target series.
Review affected title changes and inherited locks before queueing; a protected
title change requires explicit unlock and a refreshed review. Source/target
protection is retained on the verified merged series, including a new numeric ID
or an interrupted merge recovered after restart. Paths and client IDs alone are
not authority to bypass protection. This preserves policies, not whole-merge undo.
The ComicInfo editor shows protection scope but still permits deliberate authoring;
series-associated edits retain protection and enter metadata history.

Open a finished matching Task in **Tasks** and choose **Preview undo** to
see earlier values, including retained covers. This option appears for runs
that applied matches after the upgrade. Use **Next series** to review large
runs in groups of 20. The preview skips series edited since the Task and
explains when it cannot verify a series or find its history. Protected Fields
stay unless you unlock them for this undo. Your saved protection stays in place.

On the last page, choose **Undo this Task**. If covers can return, first
confirm that Kavita may resize or re-encode them. The new Task checks each
series again before restoring it, including its indexed CBZ files. It lists
restored, skipped and failed series under **Recorded result**. You can stop
the Task between series. Each restore appears in **Metadata history**.

Undo restores a previous match, including its score and confirmation, when
the Task synced or replaced it. Otherwise Undo clears the new match. Restored
series join the library’s Baseline. Scans can suggest cleared matches again.
Only a manual action such as **Auto-match unmatched** can reapply them.

Expand **Metadata history** in the comparison dialog to browse saved updates,
including before/observed-after values, native Kavita locks, and captured archive
field changes. History covers provider updates, unmatch, series-associated
ComicInfo edits, merges into an existing series, and selective restores.
Choose **Before** or **After (observed)**, select available scalar/list fields,
then use **Preview restore** to compare current and saved values. Confirm the
review before **Queue restore**; **Tasks** reports the verified result. Restores
replace selected lists exactly, including empty tags/contributors and empty text,
without fetching the original provider, changing identification, or downloading.
Protected fields require an explicit unlock and a refreshed preview. Native
Kavita locks are preserved unless their captured flags are explicitly selected.
Provider **Apply & Sync** and Unmatch are disabled while Metadata history is open;
close history before returning to those separate mutation workflows.
Previews expire after 15 minutes; confirmed plans and their snapshots remain
pinned through queue delays. New selected edits, protection changes, or changed
series/installation identity require a new review. External Kavita clients cannot
be guarded atomically: fresh reads and readback verification are best effort.
Interrupted or partially applied restores remain inspectable and cannot be
retried blindly; review current values and create a fresh preview instead.
Snapshots are retained for 180 days plus the latest 20 finished updates per
series, independently of Task/activity cleanup. Earlier activity, path-only edits,
and newly created merge targets have no snapshots. Null/absent Kavita fields and
values Kavita normalizes or ignores are shown as unsupported rather than coerced
into empty values. Retained cover images use the separately reviewed API workflow below.

Title restoration updates **ComicInfo.Series in every indexed CBZ** before the
Kavita title. It requires complete agreement between Kavita's file index and the
readable series folder, configured library mappings, and supported native locks.
In a folder that several series share, the other series' files are left alone.
It preserves current sort/localized names and their locks. Missing files,
unsupported formats, changed file fingerprints, or incomplete indexing block
the restore and require a fresh review.

Expand a file under **ComicInfo.xml to restore** to select individual recorded
fields. Other current XML, including root attributes, comments and nested page
metadata, is preserved. **Replace complete ComicInfo.xml** explicitly replaces
the entire document, or removes the ZIP entry if it was originally absent;
grouping conflicts block this action. Archive restores require content identity
captured by this version: older snapshots remain browseable but cannot authorize
an XML restore. Moves and whole merges are not reversed. XML-only changes reach
Kavita on its next library scan; restoration does not start a scan or a download.

### Cover history and restoration

**Cover history** retains original series and volume image bytes served by Kavita
before and after provider cover updates and unmatch. To enable capture, choose a
storage budget with the server/container environment variable
`HTOSHO_COVER_HISTORY_LIMIT_MIB` (an integer from 10 through 16384), then restart
H-Tosho. For example, add `HTOSHO_COVER_HISTORY_LIMIT_MIB=256` to your Compose
service's `environment` list for a 256 MiB image budget. Capture is off until an
explicit budget is configured; existing cover updates continue to work.

With capture enabled, a failed required image read, stale image/identity, or full
budget prevents the affected cover write. Missing native series locks also block
capture; unavailable volume-lock flags are recorded as unknown, never inferred.
Provider updates can still apply other eligible metadata; unmatch prepares its
required cover backups before cleanup writes. History distinguishes absent images,
failed capture, and unavailable readback, and retains observations after partial
failure or cancellation. Protected series and volume covers are neither read nor changed.

Images are deduplicated in the persistent database and follow the history
retention policy. Each image is limited to 5 MiB; capacity for a 5 MiB readback is
reserved before a cover write. Retained or pinned images are never evicted to
admit new ones. Raise the configured budget and restart before retrying a write
blocked by capacity. The limit counts image payloads and reservations, with
additional disk space needed for SQLite bookkeeping and its write-ahead log.
Review capacity against your library before enabling capture widely.

Select retained series or volume images under **Retained cover images to restore**,
then use **Preview restore** to compare **Current** with **Saved image to upload**.
Explicitly accept Kavita's image conversion and the reviewed native-lock choices
before **Queue restore**. Kavita may resize/re-encode the original backup using
its current cover settings: this is **not byte-exact restoration**. The original
backup remains retained; the actual output and available native flags are journaled.

Native locks are preserved by default when readable, or can be restored from the
snapshot or explicitly set. If Kavita does not expose a volume's native lock,
choose **Apply Locked explicitly** or **Apply Unlocked explicitly** and refresh.
The API acknowledgement is recorded separately from independent lock readback.
Absent, missing or unverified image snapshots cannot authorize an upload. Earlier
operations have no invented backups. Browsing and restoring covers never start
downloads or scans; changed images, membership, protection or identity require fresh review.

### Choose the title language

**Settings → Sources → Title language** sets which title H-Tosho proposes and
applies: **English**, **Romaji**, **Native**, **Provider's default** (the title
each source shows first), or **Keep current title**. It applies to the title
selected when you review a match, automatic matching, syncs and provider update
checks. You can override the setting for a single library from **Library tools**
on the Libraries page; that override moves with the server when Kavita's address
changes.

When a series has no title in your language, H-Tosho uses its English, romaji
or native title, in that order, then the provider's default. With **Keep current
title** on, automatic applies never write a title to Kavita or to CBZ files,
provider update checks don't propose title changes, and Title starts unchecked
when you review a match. Every other title stays available when you review a
match, and you can still check Title and pick any one.

New installs start with English. If you upgraded from a version without this
setting, it starts with Provider's default, so your titles stay as they were.
After you change it, provider update checks propose the title in the new
language for series that were matched with the old one. Titles you picked
yourself are left alone.

### Match new additions automatically

H-Tosho checks your libraries regularly and matches newly added series without
asking when the match is certain. This is on by default for every library. To
turn it off for one, open **Library tools** and switch off **Auto-match new
series**.

A match is certain when the titles are the same or nearly the same, no part
number differs or is missing on one side, and no other candidate fits equally
well. H-Tosho checks every eligible source in order. When sources link their
entries to each other, as MangaDex does with AniList and MyAnimeList, those
entries count as one candidate and the first source in your order is used.
Entries that aren't linked can still tie, with two exceptions. A one-shot, such
as a pilot chapter, loses to a full series when your copy has more than 150
pages. A coloured edition on MangaDex loses to the original unless your series'
name mentions colour. A match you rejected on Home is not
applied automatically, even if it becomes certain.

If Kavita has an AniList or MyAnimeList ID for the series, H-Tosho uses it too. It
picks the entry with that ID even when other entries have the same title, and its
own title needs to match only 72%. The ID can be wrong, so H-Tosho still asks when
the part numbers differ, when another entry's title fits better, or when the
two IDs point to different manga. These candidates are marked **ID saved in
Kavita** and listed first, unless only another title reaches 72%. The IDs are
ignored if H-Tosho itself wrote the link to one of those entries, since Kavita
may have taken them from it.

Opening Identify leaves an existing match’s score
and review status unchanged. Any other match of 72% or more is only a suggestion: it appears under
**Matches to review** on Home, and nothing is written to Kavita or to your files
until you choose **Apply & Sync**. Two different manga with the same title, for
example, still wait for your choice. The same rule applies to **Refresh
library** and **Auto-match N unmatched**.

Automatic matching also leaves alone every field you locked in Kavita, so a
description you wrote and locked there stays, and so does its lock. A locked
title is not written into CBZ files either, and a locked series cover also keeps
the volume covers. The task lists these fields under **Kept protected**. H-Tosho
locks the fields it writes too, but a later sync still updates those. If you
select a locked field yourself and choose **Apply & Sync**, it is written.

Your existing series are not changed automatically. The first time a scan or
**Refresh library** sees a library, H-Tosho records the series already in it as
the library's baseline and applies nothing to them. This also happens for a
library you add to Kavita later. Matches for these series are offered as
suggestions under **Matches to review** on Home, and nothing is applied until you
choose **Apply & Sync**.
Switching **Auto-match new series** back on takes a fresh baseline, so only
series added from then on are matched automatically. Kavita must be reachable
for that.

To match existing series in bulk, choose **Auto-match N unmatched** in the
library. It applies each certain match without asking, including to series in
the baseline, and leaves the rest as suggestions on Home.

If you upgraded from a version without baselines, libraries that a completed
scan identified keep being matched as before. Older scans
of several libraries did not list them all. If a library was empty or has no
remaining record from that scan, H-Tosho takes a baseline on its next scan
to avoid changing a newly added library by mistake.

**Refresh library**, also under **Library tools**, checks one library now.
Set the check frequency under **Settings → Kavita → Auto-scan interval**.
Refresh and matching actions show when they are queuing, then display library
job progress on the page, including on mobile. Choose **View job** for details.

Confidence shows how closely the titles agree. Volume, chapter, issue and part
markers at the end of a name are ignored, so "Berserk Vol. 3" matches "Berserk"
exactly, but different parts of a series are told apart. A longer title that only
contains your series' title scores lower.

Unconfirmed matches below 80% confidence appear in **Needs review**. These are
matches that an earlier version of H-Tosho applied by itself: they stay as they
are until you review them. Choose
**Start review** to work through the filtered queue. **Apply & next** queues the
selected changes and opens the next series; **Skip to next** leaves it unchanged.
The queue position stays visible, and closing returns you to the library list.

Libraries defaults to **Sort · Date added**, showing the newest series first.
Your selected sort order is remembered for the current browser session.

The Libraries search field matches series titles, artists, and saved tags.
Use `tag:romance` to search tags only, or `tag:"slice of life"` for a multiword
tag. Matching is case-insensitive and supports partial tag names. Tag searches
work with the match-status filter and across all result pages. Tags come from
Kavita metadata; stored match tags are used if that metadata is unavailable.

### Move Kavita to a new address

When your Kavita server gets a new address, enter it with its Auth Key under
**Settings → Kavita → Kavita connection** and save. The key is needed again
because H-Tosho only sends the saved one to the address it was saved for. If the
connection test fails, **Revert to previous connection** brings back the earlier
address and its key. H-Tosho compares the installation ID Kavita
reports. If it is the same server, your matches, Protected Fields, suggestions,
library settings, history and Tasks move to the new address, and Settings says
that the server was recognized. If you had used the new address before, your
current records win over the ones saved for it, and fields protected in either
stay protected.

A different installation gets its own records, even if it reuses a saved
address. Save the connection again after replacing a server at the same
address. Reconnecting to the earlier installation brings its records back.

When H-Tosho does not know the ID of one of them, for example because the new
address could not be reached, it asks before saving anything:

- **Same server** moves your matches, Protected Fields and other records to the
  new address, as if the ID had matched. Don't choose it for another server:
  its series would get the wrong matches.
- **Different server** leaves them with the old address, where they return if
  you switch back. The new address starts without any, or with those you saved
  there before.
- **Cancel** keeps the current connection.

After upgrading from a version that did not store the ID, open H-Tosho once
while Kavita is still at its old address, so it can recognize the server later.

### Provider updates for matched series

H-Tosho re-reads every matched series from the exact provider entry it is
matched to, every 7 days by default. Change the interval or turn it off under
**Settings → Kavita → Auto-scan interval → Days between provider update
checks**, or choose **Check matched series now**. Only changes to that entry
are reported; a different or better candidate is never suggested here, and
nothing is applied automatically.

Changes appear under **Provider updates** on Home, for example a new status,
added tags or genres, a new description, cover or volume covers. Protected
fields, values the provider stopped returning, and a title you picked from the
provider's alternatives are not reported. **Review update** opens the normal
comparison on the same match; after **Apply & Sync** the update disappears.
**Dismiss** hides that provider state until it changes again. When Discord is
enabled, each new provider state is announced once.

### Check for duplicate galleries

Search, For you, and Following cards check the local library before download.
ComicInfo source links and provider IDs in filenames such as
`Title [hitomi-301].cbz` can confirm **In library** even after a series rename.
The filename works even if the archive has no ComicInfo.

**Possible duplicate** means the metadata points to a copy worth reviewing.
Discover checks alternate titles and re-uploads under new IDs. With a matching
title and artist, it allows up to two extra pages for covers or credits, capped
at 10% of the shorter copy. With an identical page count and matching title,
an artist can also match a circle or a credit in the other title.
Different known languages stay separate. Clearing download history keeps these
checks in place.

Downloads and merge downloads compare normalized titles (including alternate
source titles), artists, language, and page counts. Matching copies appear in
**Possible duplicates** with their source and file location. Choose **Cancel**
to keep your current selection or **Download anyway** to continue with the
selected gallery. Same-source galleries already owned or queued retain their
existing duplicate guard.

Local checks read ComicInfo metadata from CBZ files in the output folder, mapped
library folders, and library paths learned when you open Libraries. You do not
need Kavita to be online during a download. Archive metadata is cached and
rechecked periodically; unreadable folders and archives without title/artist
metadata are reported as incomplete coverage.
Incomplete coverage alone does not interrupt downloads; duplicate matches still
require review before proceeding.

A gallery whose title or tags mark it uncensored or decensored, and that matches
a gallery you own whose copy is censored or not marked either way, shows
**Better edition** instead of a duplicate warning. The label can be written
"Title (Decensored)" or "Title - Decensored Version", and a source's alternate
title counts too. So does one half of a title in two parts: "Title A | Title B"
or "Title A - Title B" matches a copy called only "Title A" or "Title B", as long
as both name the same numbers, chapters, volumes, sequels and extras. This also
applies to a decensored upload on the same source.
Downloading it still opens a review (**Download better edition**); your
existing copy is never replaced or deleted. Following finds that are better
editions are counted on Home and called out in Discord notifications. To look
for better editions of what you already own, see
[Find better editions](#find-better-editions).

Older versions kept only the first 40 tags of a Hitomi or nHentai download, so
some uncensored galleries lost the tag that says so and looked unmarked.
H-Tosho finds those downloads by itself and asks their source once for the full
tag list, a few galleries at a time in the background. When the list states an
edition, your copy counts as that edition from then on, and better editions
found for a copy that turns out to be uncensored leave the list. A large library
can take a day or more. Your files and Kavita are not changed, so the missing tag
does not appear there.

These are metadata matches, not image comparisons; only a Better Edition Search
compares covers and pages, and finds works under another title by them. Known differences in language or page count stay separate;
missing metadata, unrelated source title variants, and archives without usable
ComicInfo may prevent a match. Detection metadata persists independently of
cleared download history.

### Edit metadata or merge series

Open a series card's **⋮** menu and choose **Edit ComicInfo.xml** to edit its
CBZ metadata through grouped fields. Saving preserves nested metadata and
attributes. Language name and language code are separate metadata fields.

Use **Change archive** to switch files without losing their unsaved drafts. It
lists the files Kavita records for this series, not those of other series in the
same folder. To edit a file Kavita hasn't scanned yet, browse to it.
If you close the editor, go Back (including a phone's back gesture) or follow an
in-app link, **Keep editing** preserves your drafts in every open archive.
**Discard changes** drops those drafts and continues where you were going.
Saves already queued in Tasks still run.

**Queue save** submits a background write. Follow the displayed job reference to
check completion. The archive name and save action remain visible while scrolling.

To delete a single chapter or volume, choose **Delete one file** in the same
menu, pick the `.cbz` file and confirm with **Delete file**. The series' other
files stay. The list holds the files Kavita records for this series, so scan the
library in Kavita first if a new file is missing from it. When several series
share the folder, the other series' files are left out.

**Delete files** deletes all of a series' files. When the folder holds nothing
else, the folder goes too, with its cover, metadata and system files. When it
holds other files, such as another series' or ones Kavita hasn't scanned yet,
those stay: H-Tosho deletes only the files Kavita records for this series, and
the subfolders that hold nothing else. The confirmation says how many files are
deleted and how many stay. If Kavita lists none of the folder's files under this
series, nothing is deleted: scan the library in Kavita and check your library
path mappings first.

Both are permanent, run as Tasks and ask Kavita to rescan. Neither works on a
series whose folder is the library folder itself.

To combine related series, choose **Select to merge**, select the ones to combine,
and use the merge action. On phones, sorting and selection are under
**Sort & merge**. H-Tosho needs writable access to their files. Only the files
Kavita records for the selected series are merged; other files in the same
folder stay where they are.

<details>
<summary>See the mobile interface</summary>

<p>The same library tools are available on a phone, with navigation in the menu.</p>
<img src="screenshots/libraries-mobile.png" alt="H-Tosho mobile library view with two sample series" width="360">

</details>

## Discover and download

Turn on **Doujinshi features** under **Settings → Sources** to see Discover,
the **Downloads** tab in Settings and the gallery account and key fields in
**Sources**. Open **Discover** to access five tabs:

| Tab                 | What to do here                                                                                                                                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Search**          | Search one source by keyword, tag, artist, or gallery ID, or choose **All sources** to run one query across Hitomi.la, nHentai, and E-Hentai/ExHentai at once. Preview a result, then download it or select several. |
| **For you**         | Browse up to twelve picks, select the Kavita libraries that inform your preferences, and use **Refresh picks** for another set.                                                                                      |
| **Following**       | Manage saved searches and browse new finds in **Recently added**.                                                                                                                                                    |
| **Better editions** | Tick the Kavita libraries to search, choose **Find better editions**, and review the uncensored or decensored editions found for galleries you already own.                                                          |
| **Downloads**       | Track progress, pause or resume downloads, retry failures, and view completed downloads.                                                                                                                             |

Before downloading, open **Settings → Downloads** and choose your output
folder and format. **CBZ** puts each gallery in an archive. **Folder** saves its
images in a directory. You can also set download concurrency and banned tags
here. Discover shows the current folder and format, and offers **Set output
folder** before you can queue your first download.

Open **Settings → Sources** to add an optional nHentai API key or your own
E-Hentai/ExHentai account. Under **E-Hentai account**, paste the
`ipb_member_id` and `ipb_pass_hash` cookies from a logged-in browser session
and choose the site to use (E-Hentai or ExHentai). Those cookies stay
encrypted on the server and are never sent to the browser.

Switching sources translates the current query into the other provider's syntax,
preserving shared artist/group/parody/character/language filters and exclusions.
Compatible committed searches run automatically; unfinished drafts stay drafts.
Filters or sort modes without an equivalent are listed beside the translated
query for review before searching. Catalog IDs and URLs cannot transfer across
providers. Switching back without editing restores the exact original query,
including unsupported filters. The watched-query source selector uses the same
translation rules. Both providers retain their English default.

Hitomi search uses the website's query syntax: spaces combine required terms,
`OR` combines alternatives, `-artist:sample` excludes a term, and underscores
represent spaces inside tags (`artist:sample_name`). Queries default to English
unless they specify `language:`; image sets remain excluded. Sorting supports
date added, date published, random order, and popularity today/week/month/year.
Typed `orderby:`, `orderbykey:`, and `orderbydirection:` directives also work.
Results load 25 galleries per page with the full filtered count, so searches can
be browsed beyond 1000 matches. Selections remain available across pages.

nHentai also defaults to English unless a positive `language:` or `languages:`
filter specifies another language. Its native query syntax passes through:
quoted phrases, `-tag:"full color"`, `artist:"sample name"`, `pages:>20`,
`favorites:>=100`, and `uploaded:<7d`. Plural namespaces such as `artists:` and
`parodies:` are supported. Autocomplete follows the typed tag namespace and
retains exclusions. The website's newest and popular all-time/week/today sorts
are available. nHentai results use native pages with the full matching count,
replacing the old 250-result browsing limit.

**Unified search** runs one query on all three sources at once. The shared
syntax — `artist:`, `group:`, `parody:`, `character:`, `language:`, `tag:`,
`female:` and `male:` filters, quoted phrases, `-` exclusions, and plain
keywords — is compiled into each provider's native syntax; a filter a source
does not support is reported on that source's status chip while the search
still runs on the other sources. A search takes one language; name
`language:all` for every language.

`tag:"full color"` finds a tag however a source files it, while `female:` and
`male:` are exact on Hitomi.la and E-Hentai/ExHentai. nHentai doesn't separate
them, so it matches both and says so beside its name. A filter that only some
sources offer, such as `mixed:` or `pages:`, is refused with a prompt to search
a single source.

Punctuation in a pasted title is title text, not syntax: a dash between words
(`Sword Art - Extra`) excludes nothing, and a colon inside a word (`Re:Zero`)
is searched as an exact phrase. On Hitomi.la, punctuation around a word
(`love live!`) and the word "or" are left out of the search, and a query of
nothing else is not run there. Hitomi.la can't search phrases itself, so
H-Tosho searches for the words and keeps the galleries that contain the phrase
in one title, tag, parody, character, artist or circle. A rare phrase can give
a short or empty page while there is more to check: **Load more** carries on.
The other sources don't wait for it, so under **Newest** a match found later can
appear below older cards.
Following a search with a phrase watches the other sources but not Hitomi.la.

The sort menu next to the search box offers **Newest** (the default) and
**Popular — today**, **Popular — this week** and **Popular — this month**, the
popular periods both Hitomi.la and nHentai offer. Each source is asked for the
chosen order itself. Under **Newest** the sources' results are merged into one
newest-first list, where newest means newest on that source: date added on
Hitomi.la, upload date on nHentai and posted date on E-Hentai/ExHentai. Each
source's own order is kept. nHentai's search results don't include a date, so
H-Tosho estimates one from nearby galleries to place them; the estimate is
never shown as the upload date. When it can't be estimated, for example while
nHentai is limiting requests, the sources take turns. The first page
appears once every source has answered (or timed out), so the chips show **Searching** until then. A page can end with
fewer than 25 entries when one source needs more requests before the order is
certain; **Load more** carries on from there. A card stays where it first appeared even when
an edition from another source joins it later. Under a Popular sort the
sources take turns instead, and each source's results appear as soon as it
answers. E-Hentai/ExHentai has no popular order, so under a
Popular sort it is skipped and its chip reads **Sort not supported**. Changing
the sort re-runs the current search from the first page. Typed `sortby:` and
`orderby:` directives are still refused here; use the sort menu instead.
Following a sorted search follows the same queries as a Newest one: watched
searches always check for the newest galleries.
Results load 25 unique entries at a time with **Load more**. When the same
work appears on several sources it shows once, with an **Also on** badge on
the card and an **Available from** list in the details view; choosing a variant re-targets
the preview, source link, and download at that concrete gallery. Two galleries
count as the same work when they share a title, an artist or circle, the
language, the page count, and the same censorship and colour marking. Event,
circle, parody, language and translator labels around the title don't matter,
and either side of a `Japanese | English` title can match. Copies naming
different translators stay on separate cards, as do chapters and volumes, and
so does any gallery missing one of these details. If a source
fails, the others' results stay visible and a one-time **Retry** re-runs only
the failed source. Its results are added together below the cards already
shown, in that source's own order; under **Newest** the rest of its results
then merge with the other sources by date as you load more. E-Hentai/ExHentai
is searched only when an account is saved, and saving a different account or changing downloader settings
invalidates an in-flight unified search, which then asks you to start again.

H-Tosho prevents duplicate queued downloads and remembers galleries downloaded
through the app. **For you** also leaves out works you already have in another
language, in another censorship edition or with a few pages more or less.
Uncensored editions of your galleries are listed under **Better editions**
instead. To hide a pick, open its **Tune recommendations** menu and choose
**Already have it** or **Not interested**. Use **Undo** to restore it.

### Age ratings on downloads

H-Tosho writes **Adults Only 18+** to the `AgeRating` field in ComicInfo.xml
for new Hitomi and nHentai downloads. E-Hentai and ExHentai downloads get the
same rating unless the category is **Non-H** or missing. This applies to both
CBZ files and image folders. Existing downloads stay as they are.

To hide adult series from a reader, set that account's
[age restriction in Kavita](https://wiki.kavitareader.com/guides/admin-settings/users/)
below **Adults Only 18+**. When Kavita scans CBZ files, it uses the
[highest age rating in the series](https://wiki.kavitareader.com/guides/metadata/comics/).
One adult chapter can therefore hide the whole series. Editing other ComicInfo
fields, applying a title or merging chapters keeps each file's rating.

### Tune your recommendations

The server prepares and saves daily recommendations in the background, even
when the app is closed. It checks at startup and every minute, generating picks
once per day using the server's local date. Opening the app reuses the saved
picks. If the server was offline, it catches up when started; the first opening
may wait if preparation is still running. An already open app keeps its displayed
picks until reopened or you choose **Refresh picks**. Switching pages, downloads,
and preference changes do not roll a new set.
Returning to Discover restores the last tab you used, including For you.

Picks are ranked by what sets your library apart: a tag counts when it is more
common in your library than on Hitomi, and tags that nearly every gallery has
count for little. Artists, circles, series and characters you own count too, and
two of the twelve picks try something a little different.

Use a card's **Tune recommendations** menu to tell H-Tosho what you think:

- **More like this** influences the next refresh.
- **Already have it** lets you pick the local `.cbz` archive you already own
  (by searching your indexed library archives or browsing folders) and maps the
  gallery ID to that file in H-Tosho's database without changing the archive on
  disk. The gallery stays hidden from picks without counting against its artist
  or tags, and appears as **In library** in Discover search while that file
  exists. You can also choose **Hide without linking**; **Undo** removes both
  the dismissal and the link.
- **Not interested** hides the gallery and makes similar ones a little less
  likely. It fades over about a year, and tags that most of your picks share are
  barely affected.
- Muting an artist or tag immediately hides every recommendation with it,
  including collaborations.

Galleries you dismissed before **Already have it** existed stay hidden, but no
longer affect your picks. Rating a series one or two stars in Kavita counts as
not liking it.

The **Feedback** button beside **Refresh picks** lets you undo saved preferences
or unmute artists. **Dismissed galleries** undoes dismissals. These choices survive restarts.

### Watch for new releases

Run a search, then choose **Watch** to save that query. Under **Following**,
**Check now** checks active watches. Automatic checks follow the **Check every**
setting; paused watches are excluded.

**Suggested follows**, below the Following feed, lists artists credited on at
least two galleries you downloaded (a **More like this** pick counts double)
that no watch covers yet. **Follow** adds a normal watch named after the
artist on the source most of their galleries came from; its first check is
silent. The **×** button stops suggesting that artist. Muted artists are never
suggested.

Use **Search** beside a suggested artist to open Discover's Search tab and run
an artist search on Hitomi, nHentai, E-Hentai, or **All sources**. Browser **Back**
returns you to your place in Following. If you choose E-Hentai before saving an
account, Search keeps the artist filled in and links to the account settings.

Watch controls stay above the feed. **Manage watches** opens saved searches and
the add form. Check progress and outcomes remain visible, with a link to the job.
The query field offers the same tag and artist autocomplete as Search; choose
a suggestion with the pointer or arrow keys and Enter, then select Add watch.

Use **Edit** to give a watch a readable name, move it into a folder, or choose a
cadence: inherit **Check every**, or select 15 minutes, 1 hour, 6 hours, or daily.
Setting the global **Check every** control to **Off** disables automatic checks
even for watches with a custom cadence. Pause/resume and organization changes
preserve seen galleries and review history. Changing the source or query means
adding a new watch, not renaming the existing one.

Use **Notification delivery** in each watch's editor to choose **In-app only**
or **Immediate Discord**. Discord requires global enablement. Existing digest
watches switch to immediate notifications for future finds when upgrading; old
notification backlog is not replayed.

Folders can be renamed, reordered, and deleted. Deleting a folder moves its
watches to **Unfiled**; it does not remove discoveries. Each watch shows its last
successful check, last failed attempt, effective cadence and next due time.
Due times persist through restart, and bounded sweeps select at most 20 watches
every 15 seconds. Checks inspect up to 50 provider results, not a complete
catch-up after a long pause.

The first check records existing results quietly. Later checks save finds to
**Inbox** and send eligible Discord notifications during the check Task.
Overlapping watches notify once per gallery and source. Confirmed sends and
notification errors are recorded in **Tasks**, separately from provider failures.
Results with a known upload date older than fourteen days are skipped to avoid
stale announcements. Results without a usable upload date remain eligible.

E-Hentai searches can be watched once an E-Hentai account is saved under
**Settings → Sources → E-Hentai account**. Until then, Watch and the add form
say why they are unavailable. If the account is removed, E-Hentai watches show
**needs an E-Hentai account** and wait, without counting failed checks, until
one is saved again. A watch keeps the language you searched in (English when the
query names none) and checks whichever site, E-Hentai or ExHentai, the account
selects. E-Hentai limits how fast H-Tosho can send requests: each E-Hentai check
takes several seconds and shares that limit with downloads and searches, so many
E-Hentai watches slow those down.

Watches find galleries for you; choose the ones you want to download from the
feed. Filter discoveries by folder, watch or source. Folder filters use current
membership before gallery deduplication; removed watches remain under **Unfiled /
removed watches**, with their readable name and original query retained.
If a watch no longer belongs to the selected folder, its exact-watch filter
clears to **All watches** and restarts at the first page.
**Dismiss**, next to Download, removes a find from Inbox while keeping it in
**History**; **Return to inbox** reverses that choice. Review state is saved
across sessions and shared by watches that found the same gallery. Stopping a
watch keeps its discoveries in Inbox and History.

Artist and language are saved from search results when available. Older finds
gain that context when later checks return metadata for them. **Select galleries**
supports downloading together, merging, and dismissing selected finds.

### Find better editions

A **Better Edition Search** starts from the galleries you own and looks for
their better editions, so you do not have to search for each work by hand. A
better edition is an uncensored or decensored edition of a gallery whose copy
is censored or not marked either way; it follows the same rule as the
**Better edition** verdict described under
[Check for duplicate galleries](#check-for-duplicate-galleries).

To search whole libraries, open **Discover → Better editions**:

1. Under **Search libraries**, tick the Kavita libraries to search. Nothing is
   ticked at first, and a library you leave out is not searched. Your choice
   is saved for the Kavita server you are connected to.
2. Choose **Find better editions**. One Task covers every ticked library, so
   an artist with galleries in several of them is searched once.

To search one series, open its **⋮** menu on **Libraries** and choose
**Find better editions**. Each archive of a merged series is searched as its
own gallery.

The search asks Hitomi.la, nHentai and E-Hentai/ExHentai for each artist's
galleries marked uncensored, in the language of your copies, and keeps the
ones that are better editions of a copy in the libraries you ticked. The three
sources are searched side by side, so a slow one does not hold up the others.
Follow it on **Tasks**, where it is called **Find better editions**; you can
cancel it at any time and keep what it has found. Once it has completed or
been cancelled, its summary there has an **Open Better editions** link to the
list of finds. What to expect:

- Only copies with a title and at least one artist in their metadata can be
  searched for. The Task says how many were left out. Copies already marked
  uncensored are skipped, and a work you also own uncensored produces no
  find.
- Copies outside every Kavita library folder, such as downloads not yet moved
  into a library, are not searched for.
- A search reads up to 100 results per artist and source. The Task names the
  artists that have more, so you can search those by hand.
- A search skips copies it searched in the last 30 days, so running it again
  is quick, and a search that was cancelled or failed continues where it
  stopped. A copy you added or whose title, artist or language you edited is
  searched again. After an update that improves how better editions are
  recognised, the next search covers every copy once more, so it takes longer.
  Choose **Search everything again** to ignore what was searched and send
  every query. A search for one series always searches everything. Covers and
  pages compared before are not fetched or read again, unless your copy's file
  has changed: H-Tosho keeps a short fingerprint of each, never the image.
- While a search runs, the tab shows how many artists each source has
  searched out of how many it has to search. A source with nothing to search
  says it was skipped and why. When the search ends, the tab says how it ended
  and how many new finds it made. Both link to the Task, which shows the same
  progress.
- Only one Better Edition Search runs at a time. While one is queued or
  running, or while Kavita cannot be reached, the buttons are disabled and
  say why. Better editions already found stay listed and can still be
  downloaded, dismissed and restored.
- A gallery is found by its title, artist, language and page count, and a
  source is only asked about galleries it marks as uncensored. The search then
  compares each find's cover with the cover of your copy. If they don't match,
  it also looks for six pages of your copy among small versions of the
  gallery's pages, which Hitomi and nHentai offer.
- A gallery by the same artist and in the same language is also found when its
  title is different but its cover is the same as your copy's. On Hitomi and
  nHentai its pages must match too, and it can be much longer than your copy,
  such as an extended release. On E-Hentai it may have at most 30% more or fewer
  pages than your copy. A work you already own uncensored under another title is left out
  in the same way, on Hitomi and nHentai also when your copy is a much longer
  release that contains it.
- Images are compared on your server, and yours are sent nowhere. E-Hentai pages
  count against your image quota, so none are requested. If H-Tosho can't load its image decoder, the search runs
  without comparing images and the Task says so.
- When covers or pages can't be fetched or read, the title matches are listed
  all the same, and the Task says how many galleries could not be fully
  compared. That is not a warning. If a source answered none of the image
  requests for an artist, the next search tries that artist's copies again
  instead of skipping them for 30 days. An image the source no longer has
  doesn't cause that.
- nHentai limits how fast images can be requested, so H-Tosho asks for about two
  a second. If nHentai still refuses one, the search goes on by title alone there
  and compares no nHentai images for 15 minutes. If it refuses the details that
  list a gallery's pages, only covers are compared there for as long. Browsing
  and downloads go on meanwhile. The next search tries the
  artists this affected again.

E-Hentai/ExHentai has rules of its own:

- It is searched only while an E-Hentai account is saved under
  **Settings → Sources → E-Hentai account**, on the site that account
  selects. Without an account it is skipped, and the Task says so; that is
  not a warning.
- E-Hentai limits how fast H-Tosho can send requests. A Better Edition Search
  shares that limit with downloads, searches and Following, so those are
  slower while it runs; the tab says so while an account is saved. One request
  asks for several artists at once, so their count on the tab moves in steps.
  A first search of a large library still takes several minutes. Cancel the search when you need E-Hentai for something else:
  it stops at once, and the next search continues where it stopped.
- If E-Hentai reports an exhausted quota, a temporary ban, too many requests
  or a rejected account, the search stops asking E-Hentai at once. The other
  sources finish, the Task completes with a warning that says why, and the
  artists that were left are searched the next time.
- An E-Hentai find keeps the link of the site it was found on. A find from
  ExHentai still downloads from ExHentai after you switch the account to
  E-Hentai, as long as the account can open it. A search does not tell the
  two sites apart when it skips recently searched copies, so after switching
  sites choose **Search everything again**.

What a search finds is listed in the **Better editions** tab until you act on
it. Each card names the gallery of yours it improves on (**Improves on**) and
says what the match rests on:

- **Cover matches**: the two covers show the same picture, even if one is
  resized or compressed more. The titles match as well, or it is an E-Hentai
  gallery with a similar page count under another title. Another work can reuse
  a cover, so check a find whose title differs.
- **Pages match**: at least half of the inside pages checked are in both. Either
  the covers differ or could not be compared, or the covers match and the titles
  don't.
- **Pages look different**: the covers don't match and almost none of the pages
  checked were found. It may be another work with the same title, or the same
  one redrawn or recoloured. It stays in the list and you can still download
  it, so check it first.
- **Title match only**: the covers don't match, and the pages could not be
  compared or don't settle it. It can still be the same work with a new cover,
  so check it before you download.

A cover or page with next to nothing on it says nothing either way, so it never
counts as a match.

Below that, the card compares your copy with the find, for example
**1280×1810 → 2560×3620 · 32 → 31 pages**: your copy's typical page size and
page count first, the find's after the arrow. The typical size is that of the
middle page when a gallery's pages are put in order of size; for your copy,
H-Tosho looks at six pages. Two notes tell you when you would lose something:

- **Lower resolution**: the find's pages have less than 70% of the pixels of
  yours.
- **Fewer pages**: the find is more than two pages shorter.

Neither note hides a find or stops you from downloading it. A value that isn't
known for both sides is left out. Hitomi states page sizes for every find,
nHentai only for finds whose pages were compared, and E-Hentai for none; the
other finds compare page counts only.

When a find improves on several of your galleries, all of this is about the one
the card names. Finds from before H-Tosho compared covers or sizes say nothing
about them, and those from before it compared pages can say **Title match
only**, until a search finds them again; **Search everything again** does that
at once.

Open the card to preview its pages. **Download** opens the same
**Download better edition** review as anywhere else in Discover; once the
gallery is downloaded it leaves the list. The review compares titles, so for a
find whose title differs from your copy's the download starts without it. The same work is often found on
more than one source, sometimes under another title: when you queue or download
one of the finds for a copy, the others leave **Waiting** and **Dismissed** too.
They come back if that download fails or is cancelled. A find that improves on
several of your galleries stays until each of them has another find that is
queued or downloaded, or until you have an uncensored edition under its title. A
find also leaves the list when the copy it improves on is deleted. **Dismiss** removes a wrong or unwanted find
from the list, and it stays dismissed when a later search finds it again;
choose **Dismissed** to see those finds and **Restore** one. Nothing is
downloaded, replaced or deleted automatically.

While finds are waiting, Home shows how many (for example
**3 better editions waiting**). Choose it to open the **Better editions** tab.
Dismissed and downloaded finds are not counted, and nothing is shown while none
are waiting.

### Enable Discord notifications

Open **Settings → Notifications**, enable Discord, paste your channel's webhook
URL, save, and send a test message. Notifications include automatic metadata
matches and updates, plus new watched-search results. Manual **Apply & Sync**
does not send Discord notifications; results and warnings remain in **Tasks**.

Watched-search notifications are immediate. Changing preferences or enabling
Discord does not replay old finds. Check results and Discord send outcomes remain
in the normal **Tasks** history and logs. Following does not maintain a separate
delivery log, daily digest, or notification retry queue. Notifications never
download galleries.

When many alerts arrive together, Discord may ask H-Tosho to slow down. The
Task then waits as long as Discord asks and sends the alert again, up to three
times. Its log shows the wait, and cancelling the Task ends it. Alerts that
still fail are listed in the Task and are not sent later.

## Anonymous usage data

H-Tosho sends a small anonymous report once a day: its version, platform, which
sources and features are set up, and ranges such as how many series are
matched, under a random ID for this install. It never sends addresses, names,
API keys, searches, titles or paths. Reports are on by default.

When reports are on, account setup mentions them and Home shows a notice.
Choose **Turn off** to stop reports and delete the ID, or **Dismiss** to keep
reports on. Both choices hide the notice on every device. A new install waits
until the notice appears on Home before sending anything. Upgrading keeps
your existing reporting schedule.

You can also switch off **Send anonymous usage data** under
**Settings → Account → Usage data** to stop reports and delete the ID.
Setting `DO_NOT_TRACK=1` in H-Tosho's environment also stops reports. The README's
[Anonymous usage data](../README.md#anonymous-usage-data) section lists every
field.

## How in-app updates work

H-Tosho can check for new GitHub releases and update itself from **Settings → Account → App updates** (a notice also appears in the sidebar when a newer version is available):

- **Git checkout (source install):** fetches the release tag, runs `npm ci` (or `npm install`) and `npm run build`, and restarts H-Tosho automatically. The working tree must be clean and active tasks/downloads must be idle.
- **Docker:** when only application code changed (same `Dockerfile`, Node.js requirement, and server runtime dependencies), H-Tosho downloads the verified release bundle into `/data/updates` and restarts automatically, rolling back to the base image if startup fails. If the failed version had already copied the database to upgrade it, the rollback notice names that copy ([how to restore it](../README.md#restore-a-database-copy)). Whenever a release changes the `Dockerfile`, Node.js requirement, or server runtime/native dependencies — or ships without a compatible bundle — H-Tosho warns that the **Docker image must be completely replaced**, lists the exact reasons, and provides copyable commands.

You stay signed in across restarts and updates, for up to 30 days after signing
in. Changing your username or password signs out every other browser.
If you forget the password, [reset it from the command line](../README.md#reset-a-forgotten-password).

A tab that was open during an update may say **H-Tosho was updated** when you
open a page or dialog it can no longer load, or when you change something.
Choose **Reload** to continue. The message never reloads the tab by itself.
Choose **Not now** to copy any unsaved edits first.

To prevent pages on other ports from making changes through your signed-in
browser, H-Tosho requires a header on every change, including sign-in. If you
use a reverse proxy, let it pass the header through without adding it. If you
call the API from a script of your own, send `X-H-Tosho-Web-App: 1`.
