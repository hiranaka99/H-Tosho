# Better Edition Search compares images

A **Better Edition** was judged from titles, tags and page counts, never from the images. A **Better Edition Search** now also compares the cover of each find with the cover of the **Owned Copy** it improves on and, where the covers don't match, some of their inside pages. The find says whether the cover matches, the pages match, the pages look different or only the title matches. We chose this because titles are the unstable part between **Doujin Providers**, and a title match alone doesn't tell the user how far to trust it. [ADR 0001](0001-better-edition-search-queries-by-artist.md) stands: the search still queries by artist, and images only say something about the results.

Images are compared only in a Better Edition Search. Following checks and Discover badges stay with metadata, because they must answer quickly and run often.

## How images are compared

An image is reduced to two gradient hashes of its greyscale version, 64 and 256 bits: one bit per pixel of a small grid, saying whether the pixel to its right is brighter. Re-encoding and resizing barely move such a hash. **Covers match when their 64-bit hashes differ by at most 8 bits. Inside pages match when their 64-bit hashes differ by at most 10 bits and their 256-bit hashes by at most 70.**

An image with next to nothing on it hashes to noise: two blank covers agree on every bit. One whose brightness, on the 9×8 version the 64-bit hash is computed from, has a standard deviation of 25 or less is never compared.

Six pages of the Owned Copy are sampled, at 10, 25, 40, 55, 70 and 85% of its length, and each is looked for in the gallery near the same position, allowing for the difference in length. The pages are the **same** when at least half of the sampled ones were found and **different** when at most one in six was. Anything else, or fewer than three usable pages, is **unclear**, and the find then rests on its title. Pages that look different never hide a find, because a redrawn or recoloured release looks different too.

Pages are only compared where a **Doujin Provider** lists small ones at no cost to the user. Today that is Hitomi. E-Hentai's pages count against the account's image quota, so none are requested.

## Measurements

A test on 2026-12-24 took 299 random uncensored English galleries from Hitomi and up to 100 English galleries from each of 45 of their artists (2,153 in all). A script confirmed matches by comparing inside pages; nobody checked them by eye.

- Unrelated covers differed by 32 of 64 bits on average, which is what chance gives.
- The title rule accepted 101 pairs, and 6 of them shared no checked page.
- Of 75 pairs by one artist whose covers matched but whose titles the rule rejected, 60 were the same work.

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

## Considered Options

- **Keep to metadata.** Rejected: better title rules can't tell two works with the same short title apart, or say which finds are doubtful.
- **sharp's own resize.** Rejected: see the measurements.

## Consequences

- `sharp` is a new native runtime dependency, so the release that adds it can't be installed by an in-app update. Its prebuilt binaries cover both published platforms.
- The server starts without `sharp` and loads it when a search starts. Where it can't load, the search runs on metadata alone and the **Task** says so. The image check loads it on both platforms, because the server's own start would not show that it is missing.
- A search sends one small image request per find, and reads the first page of each Owned Copy a find names. Where the covers don't match on Hitomi, it also requests the gallery's details and usually 6 to 18 thumbnails, more when the lengths differ, and reads six pages of the archive. Where they match, it still reads those six pages of the copy to state its page size, without decoding them, when the find's own size is known. The library's images never leave the user's server.
- Fingerprints are kept, by gallery ID and by archive path and change stamp, so a repeated search doesn't send those requests or read those archives again. A gallery whose images change under the same ID is therefore judged by the old ones until no search has used them for 90 days. We accept that, because checking would cost the requests this saves, and a Doujin Provider rarely changes a gallery in place.
- The thresholds were measured on Hitomi in English only. nHentai and E-Hentai covers use them untested.
