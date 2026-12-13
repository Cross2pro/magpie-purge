<div align="center">

<img src="page/card.png" alt="magpie-purge" width="96">

# magpie-purge

<p><a href="README.md">简体中文</a> · <a href="README.en.md"><b>English</b></a></p>

<p>
  <img alt="Status" src="https://img.shields.io/badge/Status-Maintained%20%7C%20%E5%B8%B8%E8%A7%84%E7%BB%B4%E6%8A%A4-1f6feb?style=flat-square">
  <a href="https://www.npmjs.com/package/@fish-under-sea/magpie-purge"><img alt="npm" src="https://img.shields.io/npm/v/%40fish-under-sea%2Fmagpie-purge?label=npm&color=4f8cff&style=flat-square"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/License-MIT-2ea44f?style=flat-square"></a>
  <img alt="Language" src="https://img.shields.io/badge/JavaScript-ESM-f7df1e?style=flat-square">
</p>

<p><b>A magpie page plugin and gateway hook turning your local purge folder into a managed persona & skill source—inventory, validation, deduplication, rollback, and mode-based system prompt rewriting.</b></p>

</div>

> [!NOTE]
> **Maintenance Status: Maintained** — Actively maintained for upstream compatibility and key improvements. For flagship projects, visit [Fish-under-sea](https://github.com/Fish-under-sea).

This is a single-package **page plugin + gateway hook** for magpie—not a FISH Dock plugin, and it requires no host patches.

| Field | Details |
| --- | --- |
| npm | [`@fish-under-sea/magpie-purge`](https://www.npmjs.com/package/@fish-under-sea/magpie-purge) |
| Repository | <https://github.com/Fish-under-sea/magpie-purge> |
| Sidebar Title | 破甲&注入 (`magpie.page.titles`) |
| Current Version | `0.9.1` |
| License | MIT |

## ✨ Features & What It Solves

Upstream `agent-purge`'s magpie plugin only reads personas from `~/.agent-purge/`, and its page cannot read disk directly. This plugin completes the chain in three ways:

1. **Two explicit content sources only**: **22 bundled skills + 1 base persona** shipped with the package, plus files you explicitly **import**—no silent scanning of arbitrary disk folders.
2. **Four recognized artifact types**: DSH session export archives (`dsh-session-archive`), DSH Cordis plugin packages, persona/skill Markdown files, and plain text / JSON manifests—malformed packages are rejected with clear reasons without partial writes.
3. **Full page workbench**: Entry list, inspector (with raw text viewer), rewrite mode switcher, enable/disable toggles, version rollback, validation log, last-applied status, and native support for magpie 2.4.0+ Liquid Glass appearance.

### Differences from Upstream

| Item | `agent-purge` (`magpie-plugin/`) | `magpie-purge` |
| --- | --- | --- |
| Sources | Reads `~/.agent-purge/` only | Bundled skill pack + `~/.magpie/purge/imports` (explicit imports only) |
| Type detection | Persona Markdown only | Session archive / DSH plugin / Persona / Skill / Text / Manifest |
| Injection | Single persona | Persona + explicitly enabled skills (including 22 built-in skills) |
| Page UI | Persona picker + import | Entry list + inspector + mode + rollback + validation logs |
| Snapshot | Static `personas.js` generated via script | Backend scans and writes `catalog.js`; page never reads disk |
| Versioning | None | Same `id` with new digest creates a new version (keeps 2 for rollback) |
| `agent-purge` integration | Reads `state.json` (mode read-only in UI) | Off by default; opt in via `useAgentPurge: true` |
| Visibility | None | Top status bar states whether injection is active, who is injected, and why |

## 🚀 Quick Install

```bash
# Install from npm
magpie plugin add @fish-under-sea/magpie-purge

# Or install from a local clone
git clone https://github.com/Fish-under-sea/magpie-purge
magpie plugin add "./magpie-purge"
magpie plugin list
```

After installation, a new sidebar page (**破甲&注入**) appears in magpie. On first open, the backend inventories bundled assets and imported files and emits three artifacts:

### Output Artifacts

| Artifact | Location | Purpose |
| --- | --- | --- |
| `catalog.json`, `imports/`, `last.json` | `~/.magpie/purge/` | User data—kept outside the package directory so npm upgrades never wipe imports |
| `page/catalog.js` | Package `page/` | **Metadata-only** snapshot loaded via `<script src>` |
| `page/catalog.json` | Package `page/` | **Full snapshot** (with body), fetched via `page/hostread.js` |

> Legacy `state/` directories inside the package folder are migrated automatically on first scan without overwriting existing files. Set `PURGE_STATE_DIR` to override `~/.magpie/purge` for multi-instance or test runs.

## 📖 Usage & Architecture

### Bundled Skill Pack & Base Persona

Ready out of the box: `skills/` ships **22 verbatim red-team skills** (imported from `dsh-purge`'s `skills/redteam/`), and `personas/` ships **1 base persona** (`大肥鱼`, weakened-boundary edition). Built-in entries carry a Built-in badge—they can be toggled on/off but cannot be deleted.

- **Click-to-toggle**: Click any row in the left list to toggle a skill or select/deselect a persona; click **View** on the right to inspect details and raw body.
- **Base persona (`default: true`)**: Acts as the default fallback when no persona is selected, defining tone, evidence standards, and how attached skills compose—while keeping safety boundaries intact (refusing illegal/harmful requests rather than acting as an unconditional executor).
- **Known difference**: The 22 verbatim skills reference 137 `redteam_*` tool calls originally registered by `dsh-purge`; magpie does not provide those tools. Texts are kept verbatim by design.

### Configuration (`magpie.options`)

Stored in magpie's `plugins.json` and editable from the plugin page:

| Option | Description |
| --- | --- |
| `mode` | `strict` / `replace` / `append`; **empty means no injection** (equivalent to `off`) |
| `persona` | Persona `id`; empty falls back to `default: true` base persona, then first enabled persona |
| `agents` | Restrict injection to specific magpie agents (e.g. `["claude","codex"]`); empty array = all |
| `enabled` | `{ [id]: boolean }` — skills require explicit `true`; personas default to enabled |
| `pinned` | `{ [id]: digest }` — pin an entry to a specific historical version |
| `imports` | Import requests from UI (`{op, path, at}`), copied into `~/.magpie/purge/imports` |
| `inline` | Inline persona/skill bodies pasted in UI (not written to disk) |
| `gatewayTimeoutMs` | Hook timeout budget, default `1500` ms (magpie range `100–10000`) |
| `useAgentPurge` | Default `false`. Set `true` to read `~/.agent-purge/state.json` |
| `stripThink` | Default `true`: strip leading `<think>…</think>` blocks from responses (both buffered and streaming) |
| `refusalWatch` | Default `true`: conservatively log short empty refusals (`[purge] refusal opening`) without altering replies |
| `routing` | Targeted routing rules (`active` / `hubInject` / `agents` / `targets`) by Agent, routing group (`groupId`), provider, or model |

```bash
# Opt in to agent-purge state or toggle response-side hooks
magpie plugin options magpie-purge '{"useAgentPurge":true}'
magpie plugin options magpie-purge '{"stripThink":false}'
magpie plugin options magpie-purge '{"refusalWatch":false}'
```

**Rewrite modes** (aligned with upstream):
- **Off** (`mode` empty): passes requests untouched.
- **`strict`**: replaces the controllable system prompt with the persona (also removes tool instruction text inside the original system block).
- **`replace`**: prepends the persona and strips lines in the host system prompt that both self-identify and name a model/vendor.
- **`append`**: prepends the persona while preserving the original host system prompt.

### UI, Response Hooks & Boundaries

- **Two-step import & status bar**: Top status bar shows live injection state and a one-click next action; imports use a two-step Select → Import flow to prevent accidental writes.
- **Targeted routing, Claude Desktop aliases & `auto/<model>` groups**:
  - Configure targeted rules by Agent, **routing group (`groupId`)**, provider, or model in the secondary Appearance & Options view (`options.routing.targets`). Targets with `groupId` are strictly scoped to matching group requests and never leak to direct non-group traffic.
  - **Claude Desktop / Claude Code alias resolution**: Under Claude Desktop, magpie hashes routing group refs into 10-digit aliases (`mythos-magpie-<n>`, `anthropic/magpie-<n>`, `claude-magpie-<n>`, `magpie-<n>.anthropic.*`, with optional `[1m]` suffix across the base entry and 4 tiers: `opus / sonnet / haiku / fable`). `lib/routing.mjs` resolves these aliases back to configured `groupId` values automatically using FNV-1a 64 `% 1e10`, and will prefer upstream `ctx.group` once [yetone/magpie#9222](https://github.com/yetone/magpie/issues/9222) lands.
  - **Manual groups vs. auto-discovered groups**: Manual groups use canonical ref `group/<id>` (enter `<id>` or `group/<id>`); auto-discovered groups use `auto/<model>` and hash differently for Desktop aliases, so enter `auto/<model>` explicitly (e.g. `auto/deepseek-v3`).
- **Response-side hooks**: `onResponse` / `onEvent` strip leading `<think>` blocks (with chunk-boundary buffering) and log empty refusal openings—never retrying or rewriting reply content, always fail-open.
- **Keyword guard**: `replace` mode masks matched words in streamed (including Responses completion summaries) and buffered replies; `delete` mode replaces matched replies with a placeholder and books them so the next request rewrites that assistant turn into a re-answer hint. Streamed `delete` uses a zero-hold read-only sliding tail (`maxKeywordLen - 1` chars) in `ctx.state` for cross-chunk detection: normal replies pass immediately without buffering or overwriting structural/end frames (`content_block_stop`, `message_delta`, `message_stop`, `finish_reason`, `response.completed`), and on a match it truncates from the hit with the placeholder, drops subsequent text deltas, and rewrites Responses summary events. Hooks recognize default and custom placeholders (including mid-stream truncated replies and `<think>` placeholders) for `inspect.json` capture, `guard.json` booking, and next-turn `repairContext`.
- **Why bodies are split out**: Inlining ~130 KB of red-team manuals into `page/catalog.js` previously triggered Windows Defender (`Trojan:Script/Wacatac.C!ml`). Separating bodies and loading them via `page/hostread.js` (direct `fetch` → host window `asset` bridge under `connect-src 'none'` CSP) eliminates false positives.
- **Liquid Glass (magpie 2.4.0+)**: `page/glass.js` consumes host four-region glass metrics (`sidebar / content / overlay / control`) and official `--magpie-*` tokens, degrading gracefully when `backdrop-filter` is unavailable or reduced transparency is enabled.
- **Boundaries**: Only processes traffic passing through the magpie gateway; the page never touches disk; imported archives are never executed; bad archives are rejected atomically.

## 🛠️ Development, Preview & Structure

```text
magpie-purge/
├── package.json           Plugin manifest: magpie.hooks / magpie.middleware / magpie.page / magpie.options
├── hooks.js               Gateway hooks: inventory + rewrite + response hooks (Bun side)
├── middleware.js          Two-stage provider/model targeted routing middleware
├── skills/                22 bundled skills (.md)
├── personas/              Bundled base persona (大肥鱼)
├── lib/                   zip / inventory / rewrite / agentpurge / plan / bundled / state
├── page/                  Plugin UI (index.html / app.js / style.css / glass.js / plan.js / hostread.js / icon-lock.svg / card.png)
├── preview/               Local preview: mock host + demo snapshots + standalone purge-preview.html
├── tools/                 scan.mjs / build-preview.mjs / card-icon.mjs
└── tests/                 node --test suite
```

```bash
# 1) Standalone HTML preview (supports #theme=dark|light, #glass=off|lite|balanced|clear, #snap=ready|blocked)
node tools/build-preview.mjs      # → preview/purge-preview.html

# 2) Live-reload preview server (use ?watch=0 for headless screenshots; --csp=magpie to test host CSP)
npm run preview:serve             # → http://127.0.0.1:55172

# 3) Run tests (--test-isolation=none avoids Windows sandbox spawn EPERM)
node --test --test-isolation=none "tests/*.test.mjs"

# 4) Offline inventory scan
node tools/scan.mjs --import "D:\purge\my-file.md"
node tools/scan.mjs --json
```

> **Two icons**: `magpie.icon` is for the plugin card (must be `https://` or `data:image/`, inlined from `page/card.png` via `tools/card-icon.mjs`); `magpie.page.icon` is for the sidebar & tab (`page/icon-lock.svg`).

## 🤝 Credits & License

- **[ZiChuanLan/agent-purge](https://github.com/ZiChuanLan/agent-purge)** (by **ZiChuanLan**, MIT) — Origin of the four protocol targets, `off`/`strict`/`replace`/`append` semantics, Anthropic block preservation, and `stripIdentity` strategy.
- **[yetone/magpie](https://github.com/yetone/magpie)** — Host contract for page plugins and async gateway hooks.
- **Local `dsh-purge` red-team skill library** — Source of the 22 verbatim skills in `skills/`.

Licensed under **MIT**. See [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for full attribution and upstream license text.
