# Changelog

## [0.8.0] - 2026-12-06
### Added
- backup-service.js, turso.js, turso-url.js, backup-crypto.js, keystore.js, backup-health.js, server.js, chats.js, room.js: optional automatic backup of your chats to your own Turso database. Chats are encrypted on this Mac first, with a key kept in the macOS Keychain, so Turso only stores scrambled data.
- public/index.html: a recovery code is shown once when you turn backup on. You type it back to confirm you saved it.
- setup-backup.js: a small setup script that saves your database address and token in a private file.
- public/index.html: an Automatic backup section in Backup, with Back up now, Restore from cloud as new chats, and a restore test.
- backup-health.js, public/index.html: reminders when your chats on this Mac pass 200 MB, when the cloud copy passes 1 GB, or when free disk space is below 10 GB. Nothing is ever deleted automatically.
- test/fake-turso.js, test-crypto.js, test-turso.js, test-backup.js, test.js: tests for encryption, the Turso connection, the backup service and the fixes below.
- README.md: a new Automatic backup section with setup, recovery and troubleshooting.

### Changed
- backup-service.js: a backup waits 30 seconds after a change, and there is at most one backup per chat every 10 minutes.
- public/index.html: warnings that block backup, such as a key mismatch, cannot be dismissed. Only reminders can.
- .gitignore: now ignores the private backup files.

### Fixed
- backup-service.js: a backup key that does not match the cloud copy is detected, and a wiped cloud copy is detected and uploaded again.
- backup-service.js: no duplicate uploads after a lost response.
- turso-url.js: the Turso address is checked strictly before anything is sent.

## [0.7.0] - 2026-12-05
### Added
- public/index.html, server.js, chats.js: a chat list on the left with a New chat button. Chats are listed newest first, and each has a menu with Download .txt, Rename and Delete.
- public/index.html: the list can be collapsed, and on small screens it opens as a drawer.
- public/index.html, archive.js, server.js: a Backup button that backs up all your chats in one file and restores a backup. Restoring adds the backup's chats as new chats.
- chats.js, server.js: practice mode keeps its own chats in the sessions-demo folder.
- chats.js: chats are stored one file each in the sessions folder.
- test.js, README.md: tests and a README section for the chat list and backups.

### Changed
- public/index.html: the Clear button and the Save button in the header are removed.
- room.js, server.js: restoring no longer replaces the open chat.
- chats.js: your old chat file is moved to transcript.migrated.json the first time the app starts.
- room.js: each AI only sees the open chat.
- archive.js, room.js: text in a restored chat can no longer imitate the markers used in the transcript.
- chats.js, archive.js: limits of 200 chats per file and 1000 chats in total.
- .gitignore: now ignores sessions, sessions-demo and transcript.migrated.json.

### Fixed
- public/index.html: the paste card comes back after you reload the page.
- public/index.html: a stale tab keeps the text you typed.

## [0.6.0] - 2026-12-05
### Added
- public/index.html: a Save button in the header opens "Save or restore".
- archive.js, server.js, public/index.html: save a readable copy of the chat (.md) or a restorable copy (.json).
- room.js, server.js, public/index.html: restore a chat from a .json copy. It replaces the current chat, after saving a copy of it in the chat-backups folder.
- public/index.html: warnings that saved files are not encrypted and to restore only files you trust, plus notes when a copy cannot be restored.
- README.md: a new section on saving and restoring your chat.
- test.js: tests for saving, restoring and the fixes below.

### Changed
- .gitignore: now ignores chat-backups, saved chat copies and the temporary chat file.

### Fixed
- server.js: characters that take more than one byte, such as Korean text or emoji, are no longer garbled when a request arrives in pieces.
- room.js, archive.js: the chat file is now written through a temporary file, so a failed write no longer leaves it half-written.
- server.js: a request that is too large now gets a clear error instead of a dropped connection.

## [0.5.0] - 2026-12-05
### Added
- public/index.html: the first screen shows which AIs are switched on, or says that none is.
- public/index.html: a "New replies" button when something arrives while you are reading further up.
- public/index.html: new replies fade in gently, unless your device is set to reduce motion.

### Changed
- public/index.html: the "Round Table" name now shows in the header, and the "MOCK MODE" badge is now "Practice mode".
- public/index.html: the Copy button sits at the top of each reply, beside the AI's name.
- public/index.html: the message box hint names an AI that is switched on as the @mention example.
- public/index.html: the waiting line shows every AI that is thinking and the seconds passed, suggests Stop after 30 seconds, and says "Stopping…" once you press it.
- public/index.html: the paste card uses the colour of the AI it is asking for, and its Send button stays off until you have pasted or typed something.
- public/index.html: better colour contrast, keyboard focus and screen reader messages.
- README.md: wording updated for "Practice mode" and the new Copy button position.
- docs/screenshot.png: replaced with a capture of this version.

### Fixed
- public/index.html: a half-typed pasted reply is no longer wiped while the same request is still waiting.
- public/index.html: new replies no longer redraw the whole chat or pull you to the bottom while you are reading further up.
- public/index.html: holding Enter or double-clicking Skip no longer runs through several paste requests at once.

## [0.4.1] - 2026-12-02
### Changed
- README.md: rewritten with a clearer structure, how to use, quit and update the Mac app, how each AI is connected, and the Normal/Advanced models.
- docs/screenshot.png: replaced with a capture of the current design.
- .gitignore: now ignores .DS_Store and .claude/.

## [0.4.0] - 2026-11-29
### Changed
- public/index.html: chat-focused redesign with a slim header showing the logo and version, AI replies without bubbles, and a floating composer.
- public/index.html: the seats moved out of the header into a participants button in the composer. It opens a panel (a bottom sheet on phones) with an on/off switch and a Normal/Advanced choice for each AI.
- README.md: wording updated to match the new participants panel.

## [0.3.0] - 2026-11-29
### Added
- public/index.html, config.json: Normal/Advanced model mode for Claude, Gemini and Codex, chosen per AI from a menu on its seat; the choice is saved in the browser.
- adapters.js, room.js, server.js: the chosen mode is validated and applied to every turn of a message.
- README.md: how to use the modes, change the models and return to each tool's own default.
- test.js: tests for modes and mention routing.

### Changed
- config.json: Normal (the default) now passes explicit models instead of each tool's own default: Sonnet for Claude and GPT-5.6 Luna for Codex, both at low effort. Models are listed under "modes".

### Fixed
- server.js: an @mention can no longer reach an AI whose seat is switched off.
- public/index.html: header and composer layout on small screens.

## [0.2.0] - 2026-11-29
### Added
- adapters.js, config.json: optional Gemini via the Gemini API with your own key file (~/.config/round-table/gemini-key). The seat is hidden without a key; the default model is gemini-3.5-flash-lite.
- public/index.html: privacy note shown while the Gemini seat is selected, and plain-English hints for common Gemini errors.
- adapters.js, room.js, server.js: the Gemini key is hidden if it appears in messages, errors or the transcript.
- README.md: plain-English notice (non-affiliation, use your own accounts and each company's terms) and "Add Gemini" setup steps.
- server.js: requests must carry a 127.0.0.1 or localhost Host header with the server's port.

### Changed
- public/index.html: the app title is now "Round Table Chat".
- room.js: Stop also aborts a waiting Gemini request.
- package.json: updated description.

### Fixed
- server.js: an @mention only counts when it stands on its own (not inside an email address), and a mention no longer sends to a deselected Gemini seat.
- README.md, Install on Mac.command: corrected the instructions for quitting the Mac app.

### Removed
- config.json: the Gemini CLI seat.

## [0.1.11] - 2026-11-15
### Added
- Install on Mac.command: double-click installer for macOS.
- README.md: screenshot (docs/screenshot.png) and a "Quick start (Mac)" section.

### Changed
- public/index.html: agent replies render bold, inline code, headings and lists safely; table text is not rendered as a grid.

## [0.1.10] - 2026-11-15
### Changed
- public/index.html: the header logo and browser-tab favicon now use the app icon (embedded as base64 PNG data URIs).

## [0.1.9] - 2026-11-15
### Changed
- public/index.html: full UI redesign with messenger-style chat bubbles, seat pills at the top to pick agents, an inline Muse paste card inside the conversation, friendly "couldn't answer" notices with a Details toggle, inferred turn dividers, and a compact composer.

### Added
- server.js: the port can be overridden with the PORT environment variable (default 3737).

## [0.1.8] - 2026-11-15
### Changed
- public/index.html: the page remembers which agent checkboxes were ticked (localStorage key "roundtable.agents"); agents with no saved entry default to ticked.

## [0.1.7] - 2026-11-15
### Added
- assets/icon-1024.png: the app icon (1024x1024 PNG, transparent corners).
- scripts/make-mac-app.sh: converts the icon to applet.icns (sips/iconutil) and removes osacompile's default icon asset catalog so the app uses it.

## [0.1.6] - 2026-11-15
### Added
- scripts/make-mac-app.sh: builds ~/Applications/Round Table Chat.app, which starts the server, opens the browser, and stops the server on Cmd+Q (skips starting a second server if port 3737 is in use).
- README.md: "Launch like a Mac app" section.

## [0.1.5] - 2026-11-13
### Changed
- README.md: documents the Codex/ChatGPT agent, warns that Gemini is blocked on free personal Google accounts and that Muse makes the room wait for a paste, and updates usage notes.

## [0.1.4] - 2026-11-13
### Changed
- public/index.html: in the question box, Enter now sends the message and Shift+Enter inserts a newline (Cmd/Ctrl+Enter still sends; IME composition is ignored); placeholder updated.

## [0.1.3] - 2026-11-13
### Added
- config.json: new "Codex" CLI agent (`codex exec -s read-only --skip-git-repo-check --ephemeral -`, prompt via stdin).

### Changed
- public/index.html: the "Rounds" dropdown is now "How many turns?" with plain-language options (values still 1/2/3), reworded hint, and a placeholder that no longer hardcodes agent names.

## [0.1.2] - 2026-11-13
### Added
- Header now shows "v<version> · updated <date>"; server.js reads the version from package.json and the date from the latest CHANGELOG.md heading, and /api/state returns `version` and `updated`.

## [0.1.1] - 2026-11-13
### Fixed
- adapters.js: on non-zero exit, the rejection message now falls back stderr -> stdout -> "exit code N", so CLI errors printed to stdout (e.g. claude "Not logged in") are shown.

## [0.1.0]
- Initial release.
