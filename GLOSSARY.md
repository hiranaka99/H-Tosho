# H-Tosho

H-Tosho manages Kavita manga, light novel and doujinshi libraries: matching series to metadata sources, protecting user-curated metadata, downloading galleries, and merging archives into Kavita series.

## Language

**Anonymous usage report**:
The daily report H-Tosho sends under a random ID for this install, with versions, platform, sources, features and approximate counts. On a new install, reports wait for the notice on Home. **Dismiss** keeps reports on and **Turn off** stops them and deletes the ID.

**Library Path Mapping**:
The configured pair of paths that identify the same library folder as Kavita and H-Tosho each see it.
The Library Path Mapping module (`server/src/kavita/libraryPaths.ts`) owns translation in both directions: Kavita→host (a Kavita-reported path to the folder H-Tosho opens) and host→Kavita (a host folder to the path Kavita is asked to scan). An operation takes one translator at its start and answers every translation from that snapshot of the mappings, so a settings save mid-operation never mixes two versions in what the translator answers.

**Doujin Provider**:
A gallery site H-Tosho searches, watches and downloads doujinshi from: Hitomi, nHentai, or E-Hentai (including ExHentai).
_Avoid_: Gallery source, provider (on its own)

**Adult download**:
A gallery the **Doujin Provider** classifies as adult. H-Tosho records **Adults Only 18+** in ComicInfo.xml when it saves the gallery so Kavita can apply account age restrictions.

**Doujinshi features**:
The optional features that use **Doujin Providers** for adult gallery content, including Discover, recommendations, Following, downloads and **Better Edition Search**. Turning them off hides gallery features and keeps files, follows and history. Matching against **Metadata Providers** works independently.

**Suggested Follow**:
A recommendation to follow an artist based on downloaded galleries or picks marked **More like this**. It proposes a **Doujin Provider** for the artist’s watch.

**Metadata Provider**:
A catalog H-Tosho matches Kavita series against to obtain their metadata: AniList, MangaDex or MyAnimeList.
_Avoid_: Provider (on its own), metadata source

**Title Language**:
The user's choice — globally or overridden per library — of which **Metadata Provider** title H-Tosho proposes and applies by default: English, romaji, native, the provider's default, or **Keep current title** (which leaves titles out of automatic applies and update checks, and leaves Title unchecked in Identify). A title missing in that language falls back to English, romaji, native, then the provider's default. The user can still pick any other title, and an **Edition Label** is kept whatever the language.
_Avoid_: Preferred language (that is the language of the release or a search), locale

**Baseline**:
The series a Kavita library already held the first time H-Tosho scanned it, or when **Auto-match new series** was last turned on for it. Scans never match these series automatically; they are offered as **Match Suggestions** instead. Each Kavita connection and library has its own Baseline. Undoing a matching **Task** adds the restored series to it.
_Avoid_: Existing series list, snapshot, initial scan

**Content Type**:
The kind of work H-Tosho searches for in a library. **Automatic** follows Kavita's library type. **Light novels** limits matches to novels, and **Manga** gives manga priority in a tie. Changing it clears the library’s suggestions for the next search and leaves applied matches alone.

**Certain Match**:
A **Metadata Provider** entry H-Tosho may apply to a series without anyone choosing it: the title is the same or nearly the same, the part numbers agree, and no other entry fits equally well. Entries that **Metadata Providers** link to each other as the same work count as one, taken from the first provider in the user's order. A one-shot loses a tie when the series is clearly longer, and so does a coloured edition the series' name doesn't mention. An entry whose ID Kavita has for the series wins a tie and needs only a title worth suggesting, unless another entry's title fits better or that ID came from a link H-Tosho wrote. A work the user rejected is never certain. Only novels qualify in a light-novel library. In a manga library, a manga wins a tie with a novel. Anything less certain becomes a **Match Suggestion**.
_Avoid_: Confident match, exact match (a near-exact title can be certain, and an exact title shared by two manga is not)

**Match Suggestion**:
A **Metadata Provider** entry H-Tosho found for a series without a match and offers for review on Home. It changes nothing in Kavita or in files until the user applies it.
_Avoid_: Suggested match, candidate (one series can have several candidates; the Match Suggestion offers the best one not rejected), automatic match

**MangaDex Cover Selection**:
For each volume, H-Tosho prefers English covers, then Japanese, then all other languages, choosing the most recently updated cover in the preferred group and keeping the first result on an exact tie. The series uses the Volume 1 cover when available and MangaDex’s main cover otherwise.

**Protected Merge**:
An operation that combines local archives and queued downloads into a single Kavita series folder while preserving every affected series' **Field Policy** and blocking unapproved title changes.
_Avoid_: Merge protection, series merge job, merge group

**Edition Label**:
The part of a series title that states its censorship edition, such as "(decensored)", "[Uncensored]" or "[Censored]". It describes which release the user owns, not the work, so it stays in the title when a **Metadata Provider** title replaces the rest, and is added when the series' **Doujin Provider** tags say the release is uncensored.
_Avoid_: Title suffix, release tag, censorship tag (tags are a separate field)

**Owned Copy**:
One gallery the user already has: a single archive in the library or output folders, or a gallery downloaded through H-Tosho. A Kavita series merged from several galleries holds several Owned Copies.
_Avoid_: Owned gallery, owned series, library entry

**Better Edition**:
A gallery on a **Doujin Provider** that is marked uncensored or decensored and is the same work, by the same artist, in the same language, as an **Owned Copy** that is censored or not marked either way. It is judged from titles, tags and page counts; a **Better Edition Search** also compares covers and inside pages, says whether they match, and accepts a different title when they do. It never replaces the Owned Copy on its own.
_Avoid_: Uncensored version, upgrade, duplicate (a Better Edition is not a duplicate)

**Better Edition Search**:
A search H-Tosho runs on the **Doujin Providers**, starting from the **Owned Copies** in a chosen series or library, to list their **Better Editions**, each with what its match rests on: **Cover matches**, **Pages match**, **Pages look different** or **Title match only**. It only lists what it finds; the user decides what to download. It runs as a **Task**.
_Avoid_: Uncensored search, edition sweep, upgrade scan

**Field Policy**:
The set of metadata fields a user has locked on a Kavita series so automatic syncs, restores, and **Protected Merges** cannot overwrite them without explicit approval.
_Avoid_: Protection settings, field locks

**Protected Field**:
A single metadata field in a series' **Field Policy**. When a sync leaves a Protected Field untouched, it is doing what the user asked: it is reported as information, never as a warning.
_Avoid_: Locked field (Kavita's own native locks are a separate thing, though automatic matching keeps and reports the fields the user locked there in the same way)

**Move Intent**:
A durable, hash-verified record of a single archive move written before moving the file so a **Protected Merge** can safely recover after a crash or interruption.
_Avoid_: Pending publication, move checkpoint

**Task**:
A unit of background work H-Tosho runs on the user's behalf, such as a library scan, a series sync, a metadata restore or a **Protected Merge**. Tasks are listed on the Tasks page. A gallery download is not a Task.
_Avoid_: Job (the code's name for a Task; keep it out of user-facing language)

**Undo preview**:
A read-only list of the matches a **Task** applied, the earlier values that could return and the series that would be skipped. **Protected Fields** stay unless explicitly unlocked for this undo. **Undo this Task** starts a separate **Task** that rechecks each series before restoring earlier values. A previous match returns when the Task replaced or synced it. A new match is cleared.

**Settle**:
A **Task** or download settles when nothing more will happen to it without the user. A Task settles when it completes, fails or is cancelled. A download settles when it completes or fails with no automatic retry pending; a cancelled download has settled, while a paused one or one with a retry scheduled has not. A Task retry is a new Task that settles on its own, and a download the user retries can settle again.
_Avoid_: Finish, done (they blur whether an automatic retry is still coming)

**Download Phase**:
Where a gallery download stands: queued, resolving, downloading, packing, paused, retry scheduled, failed, cancelled or completed. Failed, cancelled and completed downloads have **Settled**; a paused one has not, but unlike the others it moves on only when the user resumes it. Every screen names a phase the same way.
_Avoid_: Download status, active download (it blurred whether paused downloads or scheduled retries count), retrying or waiting to retry (nothing is being retried until the retry starts)

**Page Transfer**:
The part of a gallery download that retrieves one page from a **Doujin Provider**, including any retries or switches between mirrors for that page. Page retries keep the **Download Phase** at downloading, while a scheduled retry applies to the whole gallery download.

**Retry Family**:
A **Protected Merge** and all of its subsequent retries, linked together so completing or recovering any attempt updates the retained evidence across every sibling attempt.
_Avoid_: Root job group, retry siblings
