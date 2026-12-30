# PlainSync for Obsidian

Sync your Obsidian vault directly with a self-hosted PlainSync folder server over HTTP/HTTPS. Works on desktop and mobile (Windows, macOS, Linux, Android, iOS).

Unlike blob- or database-based sync tools, PlainSync keeps your vault as ordinary plain files on your server so scripts, editors, and backups can work directly on the folder.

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

1. On your PlainSync server, create a device token and import URI:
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

- **Synced:** Markdown notes, attachments/binary files, and optionally hidden dotfiles outside Obsidian's configuration folder (toggle **Sync hidden files** in settings).
- **Not synced:** Obsidian's configuration directory (`.obsidian/`), `.git/`, `.trash/`, `.sync-trash/`, OS/editor temporary files, and any custom **Ignore patterns** you configure.

## Network usage & security model

- **Network access disclosure:** PlainSync sends HTTP/HTTPS requests **only** to the self-hosted PlainSync server URL(s) you configure (`Server URL` and optional `Local URL`). It does not contact any third-party servers, cloud services, or telemetry endpoints.
- **No end-to-end encryption (no E2EE):** data is encrypted in transit when you connect over HTTPS (via reverse proxy or Cloudflare Tunnel), but files are stored as **plain, unencrypted files on your server's disk**. This is by design so local tools can access the vault directly. Host PlainSync only on hardware you own and trust (home server, Raspberry Pi, or NAS).
- **Credentials:** your device bearer token is stored locally in the plugin's `data.json` inside your vault's plugin directory and is transmitted in the `Authorization: Bearer` header.

## Important notes

Bulk deletions require confirmation before PlainSync applies them to your local vault or server vault.

### Do not mix with iCloud, OneDrive, Dropbox, or other sync tools
Do **not** place a PlainSync-managed vault inside a folder simultaneously synced by iCloud Drive, OneDrive, Dropbox, Google Drive, Syncthing, or Obsidian Sync. Running two sync engines against the same folder can cause duplicate conflict copies or unintended file deletions.

### Cloudflare Tunnel / Proxy (WAF Skip rule)
If your server is fronted by Cloudflare, Managed WAF / OWASP rules can falsely block Markdown notes containing code snippets, SQL, HTML, or special characters in `?path=` with `403 Forbidden`.

Create a Cloudflare **WAF Custom Rule** for your sync hostname:
- **When:** `Hostname equals sync.example.com` and `URI Path starts with /api/v1/`
- **Then:** **Skip** → *All managed rulesets* (and *Super Bot Fight Mode* if enabled).

## Commands

- **PlainSync: Sync now** — run an incremental sync immediately.
- **PlainSync: Full rescan** — re-hash all local files and reconcile against the full server index.

## License

MIT — see [LICENSE](LICENSE).
