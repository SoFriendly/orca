# Tailtop

A visual git client with an integrated terminal, designed for AI coding assistants.

Tailtop combines a simplified git interface with a full terminal environment, so you can run Claude Code, Codex, or any CLI-based coding assistant while keeping track of your changes.

## Features

- **Integrated terminal** — Run your preferred AI coding assistant alongside git
- **Simplified git** — No staging, stashing, or complex workflows. Just commit and push.
- **AI commit messages** — Automatically generate commit messages from your changes
- **Cross-platform** — macOS, Windows, and Linux
- **On your phone** — Tailtop for iPhone is a remote for Tailtop on your computer: review and commit changes, run your assistant and use a terminal from anywhere, over Tailscale

## Requirements

- **Git** — Must be installed and available in your PATH
  - macOS: `xcode-select --install` or `brew install git`
  - Linux: `sudo apt install git` or `sudo dnf install git`
  - Windows: [git-scm.com](https://git-scm.com/download/win)
- **AI coding assistant** (optional) — Claude Code, Codex, or any CLI-based assistant you want to use in the terminal

## Download

Get the latest release:

- **macOS:** [Tailtop.dmg](https://releases.chell.app/orca-latest.dmg)
- **Linux:** [AppImage](https://releases.chell.app/orca-latest.AppImage) | [.deb](https://releases.chell.app/orca-latest.deb)
- **Windows:** [Installer](https://releases.chell.app/orca-latest.exe) | [MSI](https://releases.chell.app/orca-latest.msi)

## Tailtop on your phone

The iPhone app is the same Tailtop, built for iOS. It does not run git or a terminal itself; it drives Tailtop on your computer. The two talk directly over your [Tailscale](https://tailscale.com) network, so there is no account to create and nothing in between.

1. Sign in to Tailscale on your computer and on your phone.
2. In Tailtop on your computer, open **Settings → Remote Portal** and turn it on.
3. Open Tailtop on your phone and scan the QR code (or type the address and passphrase shown beside it).

From the phone you can open any project the desktop knows, see changed files and diffs, commit (with AI commit messages), pull and push, switch and create branches, browse history, undo or revert commits, stash, clone or create repositories, launch Claude Code, Codex and other assistants, and use a full terminal, including terminals already open on the desktop. You can pair several computers and switch between them. On iPhone Duo the tab bar becomes a side rail and wide screens show two panes.

Only devices on your tailnet can reach the portal, and each one must be paired with the passphrase before it can do anything. Unlink a phone, or change the passphrase to unlink them all, in the same settings screen. Keep Tailtop running on the computer; with the portal on, closing its window leaves it running in the background.

## Development

### Prerequisites

- Node.js 18+
- pnpm
- Rust toolchain
- Xcode Command Line Tools (macOS)

### Setup

```bash
# Install dependencies
pnpm install

# Run in development mode
pnpm tauri dev
```

### Building

```bash
# macOS
./scripts/build-macos.sh

# Linux
./scripts/build-linux.sh

# Windows (PowerShell)
.\scripts\build-windows.ps1
```

Build with version bump:

```bash
./scripts/build-macos.sh patch   # 0.1.0 → 0.1.1
./scripts/build-macos.sh minor   # 0.1.0 → 0.2.0
./scripts/build-macos.sh major   # 0.1.0 → 1.0.0
```

### Environment Variables

Copy `.env.local.example` to `.env.local` and configure:

- `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` — macOS notarization
- `TAURI_SIGNING_PRIVATE_KEY` — Update signing
- `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_R2_ACCESS_KEY`, `CLOUDFLARE_R2_SECRET_KEY` — Release uploads

## Tech Stack

- **Framework:** Tauri + Rust
- **Frontend:** React + TypeScript
- **UI:** shadcn/ui + Tailwind CSS
- **Terminal:** xterm.js
- **Git:** git2 (libgit2 bindings)

## License

MIT
