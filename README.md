# H-Tosho

**Better titles, descriptions, tags, and covers for your Kavita library.**

H-Tosho matches your manga and light novels against AniList, MangaDex, and
MyAnimeList, shows you what would change, and applies only what you approve. It
also finds and downloads doujinshi into your library.

Works with Kavita v0.9 or newer · Current version: **v5.3.0** ·
[Changelog](CHANGELOG.md)

![H-Tosho Libraries page showing five sample series with generated covers and their match status](docs/screenshots/libraries.png)

## Features

- **Fix metadata with a preview.** Compare your current metadata with a
  provider's, choose the fields to change, and apply.
- **Tell novels and manga apart.** Follow Kavita's library type or choose one
  under **Library tools**. Light-novel libraries get only novel search results.
  In manga libraries, manga wins a tie with a novel.
- **Keep new series matched.** Series you add later are matched automatically,
  and uncertain matches wait for your review. This is on by default and can be
  turned off per library. Series already in a library when H-Tosho first scans
  it are not changed automatically: their matches are offered as suggestions.
  Fields you locked in Kavita keep their value.
- **Protect and undo.** Lock fields you edited by hand, and restore earlier
  metadata or covers from history. Preview and undo a whole matching Task.
  Undo restores previous matches and clears new ones. Later edits stay safe,
  and scans won’t reapply cleared matches.
- **Hear about changes.** A weekly check flags new volumes, status changes, or
  covers on series you've matched.
- **Discover and download doujinshi.** Search Hitomi.la, nHentai, and your own
  E-Hentai/ExHentai account, and save galleries as CBZ files straight into your
  library. New adult downloads carry an [age rating](docs/guide.md#age-ratings-on-downloads)
  for Kavita's account restrictions.
- **Follow artists and searches.** Saved searches collect new releases, with
  optional Discord notifications.
- **Recommendations and duplicate checks.** Get daily picks based on your
  library, and a warning before you download something you already own.
- **Edit files.** Edit ComicInfo.xml inside CBZ files and merge related series.
  H-Tosho asks before Back or an in-app link discards unsaved ComicInfo edits.

The [user guide](docs/guide.md) covers every feature in detail.

## Install

### Docker (recommended)

```bash
mkdir h-tosho && cd h-tosho
curl -fsSLO https://raw.githubusercontent.com/hiranaka99/H-Tosho/main/docker-compose.yml
docker compose up -d
```

Open **http://localhost:8787**, or your server's address on port 8787. Your
data is kept in the `h-tosho-data` volume. Prebuilt images are published for
`linux/amd64` and `linux/arm64`.

### Without Docker

Requires Node.js 26.13.1 or newer.

```bash
git clone https://github.com/hiranaka99/H-Tosho.git
cd H-Tosho
npm install
npm start
```

H-Tosho listens on `127.0.0.1:8787` and keeps its data in `server/data`. See
[Configuration](#configuration) to change either.

## Getting started

1. **Create your account** on the first visit. H-Tosho then asks whether to
   turn on **Doujinshi features**, which show adult content. Choose **Keep
   off** to hide Discover, gallery sections on Home and download settings.
   You can change your answer in **Settings → Sources**. Upgrading an installation
   that already has an account keeps these features on without asking.
2. **Connect Kavita.** In Kavita, create an Auth Key for an admin account under
   **User Settings → Manage Auth Keys**. In H-Tosho, enter your Kavita address
   (without `/api`) and the key under **Settings → Kavita → Kavita connection**.
   In Docker, use an address the container can reach, such as
   `http://kavita:5000`. `localhost` there means the H-Tosho container itself.
3. **Choose your metadata sources** under **Settings → Sources**. AniList and
   MangaDex work without an account; MyAnimeList needs a Client ID.
   Series get their English title by default; pick another language or **Keep
   current title** under **Settings → Sources → Title language**, or override
   it for one library in **Library tools**.
4. **Open Libraries**, click a series, review the proposed changes, and choose
   **Apply & Sync**.

### Library folders

H-Tosho needs filesystem access to download into your library, edit CBZ files,
or merge series. Mount the library folders in `docker-compose.yml`:

```yaml
volumes:
  - h-tosho-data:/data
  - /srv/books/manga:/mnt/manga
  - /srv/books/doujinshi:/mnt/downloads
```

Deleting a series or one of its files, applying a title that rewrites ComicInfo,
and uploading a cover from an archive's first page require access to the exact
series folder.
When Kavita and H-Tosho use different paths, open **Settings → Kavita → Kavita
library folders** and enter H-Tosho's path to the same folder (for example,
`/mnt/manga` for Kavita's `/media/Manga`). Restore access to the mounted folder
if a configured mapping is unavailable.

Archive listing and Better Edition Search for a single series can also look in
the shared download directory when no mapping applies and the series folder is
unavailable at Kavita's path. With doujinshi features on, set **Settings →
Downloads → Output folder** to a folder that a Kavita library watches, such
as `/mnt/downloads` here.

If you'd rather keep app data and downloads in plain folders than in a Docker
volume, use [`docker-compose.example.yml`](docker-compose.example.yml) instead.

## Configuration

Everything else is set in the app. These optional environment variables cover
the rest:

| Variable                         | Default                                      | Purpose                                                                                            |
| -------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `PORT`                           | `8787`                                       | Port to listen on.                                                                                 |
| `HOST`                           | `127.0.0.1` (`0.0.0.0` in the Compose files) | Address to listen on. Use `0.0.0.0` to reach H-Tosho from other devices.                           |
| `HTOSHO_DATA_DIR`                | `server/data` (`/data` in the Compose files) | Where the database and app data are stored.                                                        |
| `HTOSHO_COVER_HISTORY_LIMIT_MIB` | off                                          | Keep original covers so they can be restored later. Set a storage budget from `10` to `16384` MiB. |
| `NHENTAI_API_KEY`                | none                                         | nHentai API key for higher rate limits. A key saved in Settings → Sources takes precedence.        |
| `HTOSHO_GITHUB_TOKEN`            | none                                         | GitHub token for update checks, if you hit GitHub's rate limit.                                    |
| `HTOSHO_UPDATE_CHECK_DISABLED`   | off                                          | Set to `1` to turn off automatic update checks.                                                    |
| `DO_NOT_TRACK`                   | unset                                        | Set to `1` to turn off [anonymous usage data](#anonymous-usage-data), whatever the setting says.   |

## Updating

H-Tosho checks for new releases and can update itself under
**Settings → Account → App updates**. When a release needs a new Docker image,
it tells you; then run:

```bash
docker compose pull && docker compose up -d
```

To back up, stop H-Tosho and copy its data volume or folder. Never run
`docker compose down -v`: it deletes your data.

### Restore a database copy

When a new version has to upgrade the database, H-Tosho first copies it to the
`backups` folder inside its data folder and keeps the last two copies. If it
can't write the copy, it stops without changing the database and logs why.

Restoring a copy undoes everything changed in H-Tosho since it was made. The
version you start next upgrades the copy again, so to return to an older
version, switch to it in step 2. Replace `COPY.db` with the name of the copy,
which contains the UTC date and time it was made.

**With Docker**, in the folder with your `docker-compose.yml`:

1. Stop H-Tosho and list the copies:

   ```bash
   docker compose stop h-tosho
   docker compose run --rm h-tosho ls /data/backups
   ```

2. Only to return to an older version: set its number in `docker-compose.yml`,
   such as `image: ghcr.io/hiranaka99/h-tosho:4.8.0`, and turn off the installed
   in-app update:

   ```bash
   docker compose run --rm h-tosho rm -f /data/updates/active.json
   ```

3. Put the copy in place and start H-Tosho:

   ```bash
   docker compose run --rm h-tosho sh -c 'cp /data/backups/COPY.db /data/htosho.db && rm -f /data/htosho.db-wal /data/htosho.db-shm'
   docker compose up -d
   ```

**Without Docker**, in the `H-Tosho` folder (if you set `HTOSHO_DATA_DIR`, use
that folder instead of `server/data`):

1. Stop H-Tosho and list the copies:

   ```bash
   ls server/data/backups
   ```

2. Only to return to an older version, such as 4.8.0:

   ```bash
   git checkout v4.8.0
   npm install
   ```

3. Put the copy in place and start H-Tosho:

   ```bash
   cp server/data/backups/COPY.db server/data/htosho.db && rm -f server/data/htosho.db-wal server/data/htosho.db-shm
   npm start
   ```

## Anonymous usage data

To show how many people use H-Tosho and which features matter to them, H-Tosho
sends a small anonymous report once a day. Reports are on by default. You'll
see a note when creating your account and a notice on Home with a link to the
full list below. Choose **Turn off** to stop reports or **Dismiss** to keep
them on. Either choice hides the notice on every device.

A new install waits until you've seen the notice on Home before sending its
first report. Existing installs keep reporting as before. If reports are off,
neither notice appears.

You can also switch off **Send anonymous usage data** under
**Settings → Account → Usage data**, or set `DO_NOT_TRACK=1` in H-Tosho's
environment, which turns it off whatever the setting says:

```yaml
environment:
  - DO_NOT_TRACK=1
```

Each report contains:

- A random ID created for this install. It isn't derived from your hardware or
  accounts, and it's deleted when you turn reports off.
- The H-Tosho version, how it was installed (Docker, git checkout, standalone
  or development), the Docker image version when it runs in Docker, the CPU
  architecture, the operating system and the Node.js major version.
- Whether Kavita is connected, and which of AniList, MangaDex and MyAnimeList
  are turned on.
- How many series are matched, as a range such as `200-499`, whether new series
  are scanned for and matched series refreshed on a schedule, and how many
  Kavita library folder mappings you have (counted up to 10).
- Whether a download output folder is set, the download format (CBZ or
  folder), and how many galleries your download history holds, as a range.
- Which of Hitomi, nHentai and E-Hentai you have downloads from or follow
  searches on, how many searches you follow, as a range such as `10-49`, which
  site a saved E-Hentai account uses, and whether an nHentai API key is set.
- Whether you ran a Better Edition Search in the last 30 days, have any
  Protected Fields, have Discord notifications on, keep cover history, and
  have automatic update checks on.

Reports never include addresses, user names, API keys, passwords, cookies,
webhook URLs, searches, tags, titles, file names, paths or exact counts. Your IP
address isn't stored with them either. H-Tosho first checks whether a report
is due 10 minutes after startup, then hourly. Each report is noted in the
server log. Reports from an install that stops sending them are deleted after
400 days.

## Troubleshooting

| Problem                            | What to try                                                                                                                             |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Kavita won't connect               | Check the address and the admin Auth Key. In Docker, the address must be reachable from H-Tosho.                                        |
| Kavita has a new address           | Save it and its key under **Kavita connection**. Matches and Protected Fields move with the same server; H-Tosho asks if it can't tell. |
| A title or CBZ file doesn't change | Check the library folder mappings and write permissions, then open the job in **Tasks**.                                                |
| A download failed                  | See **Downloads → Needs attention**. Check the output folder; an nHentai API key helps with rate limits.                                |
| A followed search finds nothing    | The first check is silent by design. Use **Check now** to run it again.                                                                 |
| You forgot your password           | See [Reset a forgotten password](#reset-a-forgotten-password).                                                                          |
| Changes keep asking for a reload   | Reload the tab. If it happens again, check that your proxy forwards the `X-H-Tosho-Web-App` header.                                     |

Every scan, match, edit, and download is logged in **Tasks**, with the error
when something fails.

### Reset a forgotten password

This command asks for a new password twice, without showing what you type, and
signs out every browser. Your username, settings and data stay as they are. Run
it in a terminal on the computer that runs H-Tosho.

**With Docker**, while H-Tosho is running, in the folder with your
`docker-compose.yml`:

```bash
docker compose exec h-tosho node server/dist/resetPassword.js
docker compose restart h-tosho
```

If the first command says `Cannot find module`, your image is older than the
version you installed from inside the app. Run this instead, then restart:

```bash
docker compose exec h-tosho node -e 'import(require("/data/updates/active.json").bundleDir + "/server/dist/resetPassword.js")'
```

**Without Docker**, in the `H-Tosho` folder (if you set `HTOSHO_DATA_DIR` for
H-Tosho, set it for this command too):

```bash
node server/dist/resetPassword.js
```

Then restart H-Tosho.

Found a bug? [Open an issue](https://github.com/hiranaka99/H-Tosho/issues).
Report security problems privately as described in [SECURITY.md](SECURITY.md).
Want to help? See [CONTRIBUTING.md](CONTRIBUTING.md).

## Disclaimer

H-Tosho is self-hosted software. It does not host, mirror, or distribute any
content; it only connects to the services you configure. Some supported sources
contain adult material. Use H-Tosho only where you are of legal age and where
that content is lawful. You are responsible for following each site's terms of
service and the copyright laws that apply to you.

H-Tosho is an independent project and is not affiliated with Kavita, AniList,
MangaDex, MyAnimeList, E-Hentai, nHentai, or Hitomi.la.

## License

H-Tosho is released under the [MIT License](LICENSE).
