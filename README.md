# PlainSync for Obsidian

Sync your Obsidian vault directly with a self-hosted PlainSync folder server over HTTP/HTTPS. Works on desktop and mobile (Windows, macOS, Linux, Android, iOS).

Unlike blob- or database-based sync tools, PlainSync keeps your vault as ordinary plain files on your server so scripts, editors, and backups can work directly on the folder.

> **Server required:** PlainSync connects to your own self-hosted [PlainSync Server](https://github.com/leftdima/plainsync) (`ghcr.io/leftdima/plainsync:latest`, multi-arch `linux/amd64` + `linux/arm64`).

## Installation

### Via BRAT (recommended while in beta)
1. Install and enable the **BRAT** community plugin in Obsidian.
2. Open **Settings → BRAT → Add Beta plugin** and paste this repository's GitHub URL.
3. Enable **PlainSync** in **Settings → Community plugins**.

### Manual installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release.
2. Place them into `<your-vault>/.obsidian/plugins/plainsync/`.
3. Reload Obsidian and enable **PlainSync** in **Settings → Community plugins**.

## Quick setup

> **Back up your vault first:** before your first sync (and especially before using **Match server**), make a full copy of your vault folder on disk or in a separate archive.

1. Deploy the [PlainSync Server](https://github.com/leftdima/plainsync) pointing at your vault folder, then create a device token and import URI:
   ```bash
   docker compose exec -T plainsync /usr/local/bin/plainsync token new \
     --vault main \
     --device my-laptop \
     --server-url https://sync.example.com \
     --local-url http://192.168.1.10:8787
   ```
   The running server registers the device and prints its import URI.

2. In Obsidian, open **Settings → PlainSync** and click **Import config**. Paste the single-line `plainsync://import#...` URI generated above.

   You can also fill in **Server URL**, optional **Local URL**, and **Access token** manually. The import URI contains your access token. Keep it private.

3. Click **Test connection** to verify reachability, protocol version, and vault identity.

4. On the first sync, choose a reconciliation mode:
   - **Merge:** keeps both local and server files, creating conflict copies if the same file differs on both sides.
   - **Match server:** mirrors the server state and moves extra local files to Obsidian's trash.

### Local URL fallback
If both **Local URL** (e.g. `http://192.168.1.10:8787`) and **Server URL** (e.g. `https://sync.example.com`) are configured, PlainSync probes **Local URL** first with a short timeout for fast LAN syncing and automatically falls back to **Server URL** when you are away from home.

## What is synced

- **Synced:** Markdown notes, attachments/binary files, Canvas/Bases, and optionally hidden dotfiles outside Obsidian's configuration folder (toggle **Sync hidden files** in settings).
- **Not synced (built-in ignore):** Obsidian's configuration directory (`.obsidian/`), `.git/`, `.trash/`, `.sync-trash/`, OS and sync-tool junk (`.DS_Store`, `Thumbs.db`, `desktop.ini`, `.nomedia`, `.Spotlight-V100/`, `.Trashes/`, `.fseventsd/`, `.stfolder`, `.stversions/`, `._*`), Office/editor/download temp files (`~$*`, `*.icloud`, `*.swp`, `*.tmp`, `*.crdownload`, `*.part`, `*~`, `.#*`), and any custom **Ignore patterns** you configure.

## Network usage & security model

- **Network access disclosure:** PlainSync sends HTTP/HTTPS requests **only** to the self-hosted PlainSync server URL(s) you configure (`Server URL` and optional `Local URL`). It does not contact any third-party servers, cloud services, or telemetry endpoints.
- **No end-to-end encryption (no E2EE):** data is encrypted in transit when you connect over HTTPS (via reverse proxy or Cloudflare Tunnel), but files are stored as **plain, unencrypted files on your server's disk**. This is by design so local tools can access the vault directly. Host PlainSync only on hardware you own and trust (home server, Raspberry Pi, or NAS).
- **Credentials:** on Obsidian 1.11.4+, your device bearer token is stored in Obsidian's built-in **Keychain (`SecretStorage`)** (existing tokens in `data.json` are migrated automatically); on older Obsidian versions it falls back to `data.json` inside your vault's plugin directory. It is transmitted only in the `Authorization: Bearer` header to your configured server URL(s).

## Important notes

Bulk deletions require confirmation before PlainSync applies them to your local vault or server vault.

### Disable other sync plugins and cloud sync
Do **not** run another sync tool against the same vault folder while PlainSync is enabled. Disable **Self-hosted LiveSync**, **Remotely Save**, **Obsidian Sync**, **Syncthing**, **iCloud Drive**, **OneDrive**, **Dropbox**, **Google Drive**, and automatic `git pull` in **Obsidian Git** before enabling PlainSync. Running two sync engines against the same folder causes duplicate conflict copies, sync loops, or unintended deletions.

*(Because `.git/` is ignored by PlainSync, using Git on the server side for manual/scheduled backups is safe—just do not run automatic client-side `Obsidian Git` sync alongside PlainSync.)*

### Compatibility with other Obsidian plugins
- **Works out of the box:** **Excalidraw** (`*.excalidraw.md`), **Canvas** (`*.canvas`), **Bases** (`*.base`), **Dataview**, **Templater**, **Kanban**, **Tasks**, **Calendar**, **QuickAdd**, **Omnisearch**, **Make.md** (`.space/`), and **Copilot**.
- **Add to Ignore patterns (local caches stored in vault root):** plugins that keep large, frequently rewritten local caches/embeddings outside `.obsidian/` should be excluded in **Settings → PlainSync → Ignore patterns**—for example, add `.smart-env/` if you use **Smart Connections**.
- **Auto-edit plugins (Linter, Update time on edit):** compatible, but if a plugin automatically modifies frontmatter (such as an `updated` timestamp) merely on opening a note on two devices at once, it can trigger extra conflict copies.

### Cloudflare Tunnel / Proxy (WAF Skip rule)
If your server is fronted by Cloudflare, Managed WAF / OWASP rules can falsely block Markdown notes containing code snippets, SQL, HTML, or special characters in `?path=` with `403 Forbidden`.

Create a Cloudflare **WAF Custom Rule** for your sync hostname:
- **When:** `Hostname equals sync.example.com` and `URI Path starts with /api/v1/`
- **Then:** **Skip** → *All managed rulesets* (and *Super Bot Fight Mode* if enabled).

## Commands

- **PlainSync: Show sync status** — open the sync status, conflicts, and active URL modal (also available via the ribbon icon and settings header on mobile).
- **PlainSync: Pause or resume sync** — temporarily pause automatic syncing (e.g. during large folder reorganizations) without losing tracked changes.
- **PlainSync: Sync now** — run an incremental sync immediately.
- **PlainSync: Full rescan** — re-hash all local files and reconcile against the full server index.

## Version compatibility

PlainSync checks `protocol_version` on `/api/v1/info`. Releases sharing the same protocol version are backwards-compatible—you do **not** need to update the plugin and server at the same time unless noted below.

| Plugin (`plainsync-obsidian`) | Server (`plainsync`) | Protocol | Notes |
| --- | --- | --- | --- |
| `0.1.x` – `0.2.x` | `0.1.x` | `v1` (`/api/v1/`) | Compatible in both directions. `0.2.1+` recommended for built-in Android `.nomedia` ignore, mobile status/progress UI, and faster incremental sync. |

## License

MIT — see [LICENSE](LICENSE).
