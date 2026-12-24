# Better Edition Search queries by artist, not by title

A **Better Edition Search** asks each **Doujin Provider** once per artist for that artist's uncensored-marked galleries, in the languages of the user's **Owned Copies**, and lets the existing **Better Edition** rule decide which results are finds. We chose this over one title search per Owned Copy for two reasons. Provider searches are rate-limited (an E-Hentai query costs about 6 seconds and shares its limit with downloads, searches and Following), so the cost should grow with the number of artists, not the number of copies. And titles are the unstable part between providers (Hitomi cannot search exact phrases, and romanised or bilingual titles differ), while the artist tag is stable.

Since 2026-12-24 one E-Hentai search asks for several artists at once, and nHentai also answers from an artist's listing while its searches are taken. Both still start from the artists, for the same reasons. A measured search of nearly 200 artists had spent almost all of its 11 minutes waiting for its turn to ask about the next one.

## Considered Options

- **One title search per Owned Copy.** Rejected: for 2,000 copies by 400 artists it is roughly 3.3 hours on E-Hentai against about 40 minutes, and title matching across providers is unreliable.
- **Reading each provider's whole uncensored listing and matching locally.** Rejected: the listings are far larger than any one library's artists, and most of it would never match.

## Consequences

- A gallery marked uncensored only in its title is missed on any provider whose search does not read titles for that term.
- A gallery credited under a different artist name than the Owned Copy is missed.
- An artist's results are read up to a fixed limit (100 per provider), so a very prolific artist can be cut short; the Task says when that happens.
- What has been searched is remembered per Owned Copy and provider, not per query, so the query wording can change without discarding that memory.
