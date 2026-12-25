# Better Edition Search compares images

A **Better Edition** was judged from titles, tags and page counts, never from the images. A **Better Edition Search** now also compares the cover of each find with the cover of the **Owned Copy** it improves on and, where the covers don't match, some of their inside pages. The find says whether the cover matches, the pages match, the pages look different or only the title matches. We chose this because titles are the unstable part between **Doujin Providers**, and a title match alone doesn't tell the user how far to trust it. [ADR 0001](0001-better-edition-search-queries-by-artist.md) stands: the search still queries by artist, and images only decide among the results.

Images also find works whose titles differ. A gallery marked uncensored, by the artist and in the language of an Owned Copy, is a find under any title when the covers match and:

| Page counts                             | Inside pages              | Find              |
| --------------------------------------- | ------------------------- | ----------------- |
| At most 30% apart                       | The same                  | **Pages match**   |
| At most 30% apart                       | Not offered by the source | **Cover matches** |
| The gallery is longer by more than that | The same                  | **Pages match**   |

The 30% is of the Owned Copy's page count: a copy of 20 pages allows 14 to 26. Anything else is no find, and a page that failed to load is not a page the source doesn't offer. A result that shows a work already owned uncensored by the same rule is no find either, whatever its title. That holds for an uncensored copy much longer than the gallery too, such as an extended release or a collection, but only when the pages confirm it: six pages of the gallery are then looked for in the copy. Without pages to compare, the find stays listed. This covers all three Doujin Providers. A new one needs a matching title until the thresholds are tested there.

Images are compared only in a Better Edition Search. Following checks and Discover badges stay with metadata, because they must answer quickly and run often.

## How images are compared

An image is reduced to two gradient hashes of its greyscale version, 64 and 256 bits: one bit per pixel of a small grid, saying whether the pixel to its right is brighter. Re-encoding and resizing barely move such a hash. **Covers match when their 64-bit hashes differ by at most 8 bits. Inside pages match when their 64-bit hashes differ by at most 10 bits and their 256-bit hashes by at most 70.**

An image with next to nothing on it hashes to noise: two blank covers agree on every bit. One whose brightness, on the 9×8 version the 64-bit hash is computed from, has a standard deviation of 25 or less is never compared.

Six pages of the Owned Copy are sampled, at 10, 25, 40, 55, 70 and 85% of its length, and each is looked for in the gallery near the same position, allowing for the difference in length. In a gallery that is more than 30% longer, each is looked for in all pages, up to the first 120. The pages are the **same** when at least half of the sampled ones were found and **different** when at most one in six was. Anything else, or fewer than three usable pages, is **unclear**, and the find then rests on its title. Pages that look different never hide a find, because a redrawn or recoloured release looks different too.

Pages are only compared where a **Doujin Provider** lists small ones at no cost to the user. Today those are Hitomi and nHentai. E-Hentai's pages count against the account's image quota, so none are requested.

## Measurements

A test on 2026-12-24 took 299 random uncensored English galleries from Hitomi and up to 100 English galleries from each of 45 of their artists (2,153 in all). A script confirmed matches by comparing inside pages; nobody checked them by eye.

- Unrelated covers differed by 32 of 64 bits on average, which is what chance gives.
- The title rule accepted 101 pairs, and 6 of them shared no checked page.
- Of 75 pairs by one artist whose covers matched but whose titles the rule rejected, 60 were the same work.
- Accepting a matching cover with page counts within 30% raised the copies with a confirmed Better Edition from 87 to 122, and accepting longer galleries as well raised them to 129. These counts took the 30% of the longer of the two, which lets a gallery be a little longer than the rule above does: 28 pages for a copy of 20. Only a source without pages to compare can find fewer because of that.
- Of 21 pairs whose covers matched but whose uncensored gallery was more than 30% shorter, only 10 were confirmed. They are never accepted.

The hashes were measured with Pillow. sharp resizes and weighs colours differently: with its own greyscale and resize, a hash of a generated picture moved by up to 23 of 64 bits. So sharp only decodes and shrinks to 512 pixels, and H-Tosho does the last step as Pillow does. On 300 generated files (60 pictures, each as JPEG, WebP, AVIF, half-size PNG and a 100-pixel WebP thumbnail):

|                                       | Mean      | Highest |
| ------------------------------------- | --------- | ------- |
| Difference from Pillow's 64-bit hash  | 0.08 bits | 2 bits  |
| Difference from Pillow's 256-bit hash | 0.6 bits  | 5 bits  |

Of 240 pairs of a picture with a converted version, 239 matched, and none of 14,160 pairs of different pictures did. The pair that didn't match differed by 9 bits, and by 8 in Pillow. Repeat both comparisons before changing the thresholds or how an image is reduced.

Decoding is what costs memory. Peak use of one decode with sharp 0.35.6, on generated pictures:

| Format            | 10 MP  | 25 MP  | 40 MP  | 60 MP  | 100 MP  |
| ----------------- | ------ | ------ | ------ | ------ | ------- |
| AVIF              | 182 MB | 453 MB | 708 MB |        | 1753 MB |
| GIF               |        |        | 188 MB |        | 437 MB  |
| PNG, interlaced   |        |        | 140 MB | 203 MB | 326 MB  |
| JPEG, progressive |        |        | 119 MB |        | 292 MB  |
| PNG               |        |        |        |        | 56 MB   |
| JPEG, WebP        |        |        |        |        | 6 MB    |

Two at once took twice as much. So images are decoded one at a time, up to 25 megapixels for AVIF and 60 for the other formats. An A4 page scanned at 600 dpi has 35.

### nHentai

The thresholds were tested unchanged on nHentai on 2026-12-24, before it was compared by pages or found by cover. The sample was 7 random pages of its uncensored English results (175 galleries) and the newest 100 English galleries, or all there were, of each of 30 of their artists (1,257 in all), without galleries tagged as depicting minors. Every uncensored gallery was compared with the artist's other ones, which stood in for Owned Copies, by the search's own code. The pages decided whether a match was right; nobody checked by eye.

- The title rule accepted 101 pairs, and the pages of 87 were compared: 84 confirmed, 1 different, 2 unclear.
- 27 pairs with other titles, from 13 artists, had a matching cover and acceptable page counts. The pages confirmed 19, 4 looked different and 4 unclear, so the cover alone isn't enough. The 19 raised the copies with a confirmed Better Edition from 63 to 80.
- None of 942,985 random pairs of covers by different artists matched, and none of 902,237 pairs of pages.
- 26 covers and 26 inside pages at full size all matched nHentai's small versions, by at most 2 of 64 and 7 of 256 bits.
- About 200 thumbnails in a few seconds were refused with HTTP 429, and connections after that too, for less than 13 minutes. 964 in a row at 1.8 a second were not.

To test another Doujin Provider, repeat this within its request limits.

## Considered Options

- **Keep to metadata.** Rejected: better title rules can't tell two works with the same short title apart, or say which finds are doubtful.
- **sharp's own resize.** Rejected: see the measurements.

## Consequences

- `sharp` is a new native runtime dependency, so the release that adds it can't be installed by an in-app update. Its prebuilt binaries cover both published platforms.
- The server starts without `sharp` and loads it when a search starts. Where it can't load, the search runs on metadata alone and the **Task** says so. The image check loads it on both platforms, because the server's own start would not show that it is missing.
- A search requests one cover for each result whose page count allows a match with one of the artist's copies. It reads the first page of each copy compared, once. In the sample, an artist's query returned 7 uncensored galleries at the median and 39 at the 90th percentile, and nearly all of their covers were requested when the user owned several of the artist's works. Where the titles match but the covers don't, or the covers match but the titles don't, it also requests, on Hitomi and nHentai, the gallery's details and usually 6 to 18 thumbnails, more when the lengths differ, and reads six pages of the archive. Where the user owns a much longer uncensored release with the same cover, up to 120 of that archive's pages are read, once. For any other Hitomi find it still reads those six pages of the copy once, without decoding them, to state its page size. The library's images never leave the user's server.
- Fingerprints are kept, by gallery ID and by archive path and change stamp, so a repeated search doesn't send those requests or read those archives again. A gallery whose images change under the same ID is therefore judged by the old ones until no search has used them for 90 days. We accept that, because checking would cost the requests this saves, and a Doujin Provider rarely changes a gallery in place.
- nHentai's image server bans clients that ask too fast, so the images compared there are requested at about two a second, and none for 15 minutes after a refusal. That makes a search of a large library slower on nHentai.
- The thresholds were measured on Hitomi and tested on nHentai, in English only. The nHentai test is under [nHentai](#nhentai) above. E-Hentai covers use them untested.
