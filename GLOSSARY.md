# H-Tosho

H-Tosho manages Kavita manga and doujinshi libraries: matching series to metadata sources, protecting user-curated metadata, downloading galleries, and merging archives into Kavita series.

## Language

**Doujin Provider**:
A gallery site H-Tosho searches, watches and downloads doujinshi from: Hitomi, nHentai, or E-Hentai (including ExHentai).
_Avoid_: Gallery source, provider (on its own)

**Suggested Follow**:
A recommendation to follow an artist based on downloaded galleries or picks marked **More like this**. It proposes a **Doujin Provider** for the artist’s watch.

**Metadata Provider**:
A catalog H-Tosho matches Kavita series against to obtain their metadata: AniList, MangaDex or MyAnimeList.
_Avoid_: Provider (on its own), metadata source

**Protected Merge**:
An operation that combines local archives and queued downloads into a single Kavita series folder while preserving every affected series' **Field Policy** and blocking unapproved title changes.
_Avoid_: Merge protection, series merge job, merge group

**Edition Label**:
The part of a series title that states its censorship edition, such as "(decensored)", "[Uncensored]" or "[Censored]". It describes which release the user owns, not the work, so it stays in the title when a **Metadata Provider** title replaces the rest, and is added when the series' **Doujin Provider** tags say the release is uncensored.
_Avoid_: Title suffix, release tag, censorship tag (tags are a separate field)

**Field Policy**:
The set of metadata fields a user has locked on a Kavita series so automatic syncs, restores, and **Protected Merges** cannot overwrite them without explicit approval.
_Avoid_: Protection settings, field locks

**Protected Field**:
A single metadata field in a series' **Field Policy**. When a sync leaves a Protected Field untouched, it is doing what the user asked: it is reported as information, never as a warning.
_Avoid_: Locked field (Kavita's own native locks are a separate thing)

**Move Intent**:
A durable, hash-verified record of a single archive move written before moving the file so a **Protected Merge** can safely recover after a crash or interruption.
_Avoid_: Pending publication, move checkpoint

**Retry Family**:
A **Protected Merge** and all of its subsequent retries, linked together so completing or recovering any attempt updates the retained evidence across every sibling attempt.
_Avoid_: Root job group, retry siblings
