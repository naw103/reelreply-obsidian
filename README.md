# ReelReply for Obsidian

Share the notes you choose with ReelReply, so your replies can draw on what you know.

Obsidian vaults are local files, so this plugin pushes notes to ReelReply; ReelReply never reaches into your vault.

## Before you install

- **Account required.** You need a ReelReply account at [reelreply.ai](https://reelreply.ai).
- **Paid plan required.** Connected sources, including this plugin, need ReelReply Pro (or invite bonus credits that haven't expired). See [reelreply.ai/pricing](https://reelreply.ai/pricing).
- **Network use.** The plugin only talks to ReelReply at `https://reelreply.ai` (or the address you set under Advanced). It sends the notes you confirm, asks ReelReply to delete notes you stop sharing, and checks the connection and limits. ReelReply then sends the note text to OpenAI to build the summary used in your replies. The plugin contacts no other service and has no telemetry or ads.
- **Privacy.** How ReelReply stores and uses your notes: [reelreply.ai/privacy](https://reelreply.ai/privacy).

## What gets sent

- **Nothing, until you choose.** Pick folders, tags or both in the plugin settings. You'll see the list of notes that will be sent and press Confirm before anything leaves your device. If you change your choice, you confirm again.
- Chosen notes are sent to ReelReply and summarised with OpenAI to improve your replies. They're stored encrypted, never shared with your team, and only used for your own replies.
- Frontmatter is stripped before sending.
- Notes tagged `#private` (inline, in frontmatter, or nested like `#private/health`) are never sent.
- Limits come from ReelReply when you connect (currently 500 notes and 20,000 characters per note). Longer notes are skipped and listed in settings; past the note limit, the most recently edited notes win.
- When a note is deleted, renamed, tagged `#private` or leaves your chosen folders and tags, the plugin asks ReelReply to delete its copy.

The plugin keeps its connection token and the last-synced fingerprint of each note in `.obsidian/plugins/reelreply/data.json`. If you sync your vault's `.obsidian` folder somewhere, that token goes with it.

## Connect

1. In ReelReply, open **Account → Context** and choose **Connect Obsidian**. You'll get a code like `ABCD-EFGH` that lasts 10 minutes.
2. In Obsidian, open **Settings → ReelReply**, paste the code and press **Connect**.
3. Add folders or tags under **Notes to share**, check the list, and press **Confirm and sync**.

After that, changes sync a few seconds after you edit while Obsidian is open. Run **ReelReply: Sync now** from the command palette any time.

**Disconnect** in the plugin forgets the token on this device. To delete the notes ReelReply already has, disconnect Obsidian in ReelReply under Account → Context; the plugin then shows as disconnected.

## Install

The plugin isn't in Obsidian's community directory yet (that needs a review), so install it manually or with BRAT.

### Manual install

1. Build it (see Development) or download `main.js`, `manifest.json` and `styles.css` from a release.
2. Create the folder `<your vault>/.obsidian/plugins/reelreply/` and copy those three files into it.
3. In Obsidian, open **Settings → Community plugins**, turn off Restricted mode if it's on, press the reload button, and turn on **ReelReply**.

### BRAT

1. Install **BRAT** (Obsidian42 - BRAT) from Settings → Community plugins → Browse, and enable it.
2. Run **BRAT: Add a beta plugin for testing** from the command palette.
3. Enter `naw103/reelreply-obsidian` (or `https://github.com/naw103/reelreply-obsidian`). BRAT installs the latest release that has `main.js`, `manifest.json` and `styles.css` attached.
4. Enable **ReelReply** under Settings → Community plugins.

BRAT reads `manifest.json` at the repository root (or the release assets), so the release repository needs this folder's `manifest.json` and a GitHub release tagged with the exact version (e.g. `0.1.0`, no `v`).

## Development

```bash
git clone https://github.com/naw103/reelreply-obsidian.git
cd reelreply-obsidian
npm install --no-audit --no-fund
npm run dev        # watch build into main.js
npm run build      # typecheck + production build
npm test           # vitest
```

To try it in a vault, symlink this folder to `<vault>/.obsidian/plugins/reelreply` and run `npm run dev`. For a local backend, set **Settings → ReelReply → Advanced → ReelReply address** to your dev URL (`http://localhost:…` or `http://*.test`; other plain `http` addresses are refused).

Layout:

- `src/main.ts`: the plugin, vault events and the sync loop.
- `src/settings.ts`: the settings tab (connect, choose folders and tags, preview and confirm).
- `src/api.ts`: the HTTP client for `/api/v1/context/obsidian/*` on reelreply.ai.
- `src/logic.ts`: pure logic (frontmatter, tags, `#private`, selection, hashing, diffing, batching), unit-tested in `tests/`.

To release, bump the version with `npm version <x.y.z>` (updates `manifest.json` and `versions.json`), build, and attach `main.js`, `manifest.json` and `styles.css` to a release with that tag.
