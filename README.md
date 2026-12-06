# Round Table Chat

One chat window where up to four AIs read each other's replies.

![Round Table Chat in demo mode](docs/screenshot.png)

*Demo mode with fake replies (the app shows a "Practice mode" label)*

## What it is

Round Table Chat is a chat page that runs on your own computer. You open it in your web browser at http://127.0.0.1:3737 (that address always means "this computer"). You ask a question, and up to four AIs (Claude, Codex, Gemini and Muse) answer. Each one can read what the others said and react to it.

## Before you use this (please read)

- **Independent hobby project.** It is not affiliated with, endorsed by, or sponsored by Anthropic, Google, OpenAI or the maker of Muse. Claude, Gemini, Codex and ChatGPT are trademarks of their owners.
- **You use your own accounts**, and you must follow each company's terms and usage limits. Your messages count against your plan. The app never sees or stores your Claude or ChatGPT password.
- **Claude and Codex (subscription logins):** it is **not clear** whether using your subscription through another app like this one is allowed. Anthropic's documents appear to say that app developers should not send requests through users' Free, Pro or Max logins on their behalf, and its consumer terms appear to limit automated access without an API key or clear permission. OpenAI appears to recommend API keys when programs, not people, run Codex. These are our reading only and may be wrong or out of date. If unsure, ask the company. Read: [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance), [Anthropic consumer terms](https://www.anthropic.com/legal/consumer-terms), [Anthropic commercial terms](https://www.anthropic.com/legal/commercial-terms), [Codex sign-in](https://learn.chatgpt.com/docs/auth), [OpenAI terms of use](https://openai.com/policies/terms-of-use/). If you use an API key for Claude or Codex, set it up in that tool, never in this app.
- **Gemini (optional):** on Google's free tier, your conversation may be used to improve Google products and may be read by people. See [Before you use a Gemini key](#before-you-use-a-gemini-key).
- **Privacy:** replies can include personal details (for example, your town) that an AI tool remembers about you. Check before sharing screenshots.

This is information, not legal advice. Terms change. Checked December 2026.

## What you need

- A Mac. The install steps below are for Mac, and it has only been tested on a Mac. On any other computer you have to install Node.js yourself and use the Terminal way (`npm start`, see "Open, quit and update"). It may not work there.
- [Node.js](https://nodejs.org) 18 or newer. It is a free program this app runs on. Pick the "LTS" version.
- At least one AI set up (see "How each AI is connected"), **or** use demo mode, which needs no accounts. Muse needs nothing to be installed.

## Install on a Mac, step by step

1. [Download the project as a ZIP](https://github.com/trashthejay/round-table-chat/archive/refs/heads/main.zip).
2. Double-click the ZIP file to unzip it.
3. Put the unzipped folder where you want to keep it, then **do not move it afterwards**. The app runs from that folder.
4. Inside the folder, double-click **Install on Mac.command**.
5. The first time, macOS may block it. Right-click the file, choose **Open**, then click **Open** again.
6. A Terminal window opens (Terminal is the Mac app where you type commands). The installer checks that Node.js is new enough, builds the app, and then prints whether it found `claude` and `codex` ("found" or "not found"). Not found is fine if you don't plan to use that AI. It then opens the folder with your new app and waits for a key press to close.
7. The app **Round Table Chat** is now in the **Applications** folder inside your home folder (not the main Applications folder). Drag it to your Dock if you like.

## Open, quit and update

- **Open:** double-click Round Table Chat. It starts the chat and opens the page in your browser. Clicking its Dock icon again re-opens the page.
- **Quit:** right-click the Dock icon (or click with two fingers) and choose **Quit**. This stops the chat. Closing the browser tab does **not** stop it.
- **After updating the files, or editing `config.json`:** quit and open the app again.
- **If you move the folder:** run **Install on Mac.command** again.
- The Mac app always uses port 3737 (the number at the end of the address). If something is already running on 3737, the app just opens that page.
- **If the app says it could not start:** read the log file `~/Library/Logs/RoundTableChat.log` (`~` means your home folder).
- **Not on a Mac, or prefer Terminal:** open Terminal, go into the project folder, type `npm start`, and open http://127.0.0.1:3737. Press Ctrl+C to stop.

## Demo mode

Want to look around first? In Terminal, inside the project folder, type `npm run demo` (or `node server.js --mock`). All four seats answer with fake text, a **Practice mode** label shows, and no accounts are needed. Press Ctrl+C to stop.

Demo mode is now kept separate from the real app. It saves its practice chats in its own `sessions-demo` folder, so it never shows, changes or moves your real chats. Typing `PORT=3811 npm run demo` changes the port (the number at the end of the address) so you can run it next to the real app.

## How each AI is connected

| AI | How it connects | What you need | When its seat appears |
|---|---|---|---|
| Claude | Claude Code program on your computer | Claude Code, signed in once | Always (turn it off if you haven't set it up) |
| Codex | Codex command-line program from OpenAI | Codex, signed in once | Always (turn it off if you haven't set it up) |
| Gemini | Google's Gemini service over the internet | A Google AI Studio API key (optional) | Only after the key file exists |
| Muse | You paste replies by hand | Nothing | Always |

### Claude
- **What it is:** the Claude Code program from Anthropic, which runs on your computer. The app runs it as `claude -p` and never sees your password.
- **What you need:** Claude Code installed and signed in. Follow Anthropic's install steps in the [Claude Code docs](https://code.claude.com/docs).
- **How to connect:** open Terminal, type `claude`, press Enter, and sign in when asked. You only do this once.
- **Check it works:** in Terminal, type `echo hi | claude -p`. You should get a reply. Then ask Claude something in the chat.

### Codex
- **What it is:** the Codex command-line program from OpenAI. The app runs it in read-only mode, so it cannot change your files.
- **What you need:** Codex installed and signed in. Follow OpenAI's official instructions: https://github.com/openai/codex
- **How to connect:** open Terminal, type `codex`, press Enter, and sign in. You only do this once.
- **Check it works:** ask Codex something in the chat. If it can't answer, see Troubleshooting.

### Gemini (optional)
- **What it is:** Google's Gemini, reached with your own API key (a secret code that lets a program use a service; keep it private).
- **What you need:** a key from https://aistudio.google.com/apikey. The free tier needs no billing account.
- **How to connect:**
  1. Read "Before you use a Gemini key" below.
  2. Paste this into Terminal (for zsh, the Mac default). It asks for your key and saves it only in the file `~/.config/round-table/gemini-key`:
     ```
     mkdir -p ~/.config/round-table && read -s "k?Paste your Gemini key, then press Enter: " && [[ -n "$k" ]] && (umask 077; print -r -- "$k" > ~/.config/round-table/gemini-key && chmod 600 ~/.config/round-table/gemini-key); unset k
     ```
     If you press Enter without pasting anything, nothing is saved and an existing key file is kept.
  3. Gemini also gets the earlier messages of the open chat. Start a new chat first if the history is sensitive.
  4. Quit and reopen the app. Turn Gemini on in "Who is at the table" if it is off.
- **How it works:** the Gemini seat stays hidden until that file exists. The key is read only from that file (an environment variable is ignored). The key never goes in GitHub.
- **Check it works:** the Gemini seat appears in the participants panel, and it answers in the chat.
- **Turn it off:** delete the file `~/.config/round-table/gemini-key` and restart the app.
- **Privacy:** your whole conversation is sent to Google, including other AIs' replies. On the free tier, people may read it. Start a new chat first if the history is sensitive.

### Muse
- **What it is:** an AI with no program to run, so you pass messages by hand.
- **What you need:** nothing.
- **How to connect:** when Muse is asked, a paste card appears inside the chat. Copy the prompt, ask it in any other chat (ChatGPT, Perplexity, anything), paste the reply back, then press **Send reply to room** or **Skip**.
- **Check it works:** the card appears and your pasted reply shows up as Muse's message.
- **Note:** the room waits for you. Nothing else runs until you send or skip. Turn Muse off if you don't want that.

## Who is at the table

- Click the participants button under the message box. A panel called **Who is at the table** opens.
- Each AI has an **On/Off** switch and a **Normal/Advanced** choice. Press **Done** to close it.
- Everything starts **on**, so turn off the AIs you haven't set up, or the room will wait on them.
- The page remembers your choice.
- Typing `@Name` (for example `@Claude`) asks only that AI, and that AI must be on. A mention can't switch an AI on.

## Normal and Advanced modes

| AI | Normal | Advanced |
|---|---|---|
| Claude | Sonnet (low effort) | Opus (high effort) |
| Codex | GPT-5.6 Luna (low effort) | GPT-5.6 Terra (high effort) |
| Gemini | gemini-3.5-flash-lite | gemini-3.6-flash |
| Muse | none | none |

Model names can change. Advanced is smarter but slower, and uses your limit faster. Your choice is saved in the browser. If an AI fails in one mode, try the other (some free accounts lack some models).

## Using the chat

- On the empty screen, click an example question to try it.
- **Enter** sends. **Shift+Enter** starts a new line.
- The **How many turns?** menu has three options: "Everyone answers once", "Answer, then react to each other", and "Answer, react, then react again".
- Each reply has a **Copy** button at the top.
- **Stop** cancels the turns that haven't started yet.
- If an AI fails, a "couldn't answer" notice appears with a **Details** button for the technical message. The others carry on.
- Your chats are saved in the `sessions` folder inside the project folder, one file per chat. Don't share those files.
- Each AI only reads the open chat, and only the last 24,000 characters of it. Older messages in a long chat are left out of what the AIs see (you still see them).

## Your chats

The chat list is on the left. The open chat is highlighted.

- **New chat** starts an empty chat. The old one stays in the list. If the open chat is already empty, nothing changes.
- **Click a chat** to open it. You can only switch or start a new chat when the room is not waiting for replies (press **Stop**, or send or skip a pasted reply first).
- A chat is named after your first message. **Rename** changes the name (1 to 80 characters).
- **Download (.txt)** saves one chat as a plain text file you can read. It cannot be restored.
- **Delete** removes a chat for good, after asking you to confirm. You can delete another chat while the room is busy, but not the open one.
- **Backup** saves all your chats in one file (`round-table-backup-...json`). Restoring a backup **adds** its chats to your list as new chats. It never replaces or changes the chats you already have, and it works even while the room is busy. Older single-chat files saved by v0.6 can be restored the same way. Files over 10 MB, more than 200 chats, or more than 10,000 messages in one chat cannot be restored, and neither can a chat with an AI name the app does not accept. The app tells you when a backup cannot be restored.
- If a chat file cannot be read, it shows as **Unreadable chat**. It is left exactly as it is, and cannot be opened, renamed or deleted from the app.
- **Coming from an older version:** your earlier chat (`transcript.json`) is moved into the chat list the first time you start the app. The old file is then kept as `transcript.migrated.json`, so nothing is lost. If it could not be moved, a notice says so and the file is left as it is.
- Downloads, backups and chat files are **not encrypted**. Anyone who can open them can read your chat. Put them only somewhere you trust, for example your own cloud folder, and read a file through before you share it.
- **Only restore files you made yourself or fully trust**, because the AIs read the restored messages. Claude can act on this computer (Round Table does not restrict its tools), and text in a file could ask it to. Gemini sends the chat history to Google.
- After updating the app, **quit and open it again** so that the chat list works.

## Troubleshooting

- **"Couldn't answer" or not logged in:** open Terminal and type `claude` or `codex` to sign in again. Press Details on the notice to see why.
- **Gemini problems:** check the key file exists and holds only your key, then restart the app. The free tier has a limit. When it runs out, Gemini shows an error until it resets.
- **The app won't open:** read `~/Library/Logs/RoundTableChat.log`.
- **Port 3737 is busy:** another copy (or another program) is using it. The Mac app then just opens that page. Quit the other one if you want a fresh start.
- **macOS blocks the installer:** right-click **Install on Mac.command**, choose **Open**, then **Open** again.
- **Desktop folder permission prompt:** if the project folder is on your Desktop, macOS may ask to allow access. Click Allow.
- **Old version still showing after an update:** quit the app and open it again.

## Warnings

- **Claude runs with no tool restrictions** in `config.json`. Codex runs read-only. If you share this app with others, consider adding Claude's restriction options.
- **Stop does not kill a Claude or Codex command that is already running**, so it may still use your plan.
- **Gemini:** see below.
- **Screenshots:** replies may reveal personal details. Check before sharing.

### Before you use a Gemini key

- Your new message **and earlier ones, including other AIs' replies** (about 24,000 characters of recent history) are sent to Google. A new seat starts on, so start a new chat first if the history is sensitive.
- On the free tier, what is sent is used to improve Google products and may be read by human reviewers. Don't enter sensitive or personal information.
- You must be 18 or older.
- Google's terms describe the API as being for developers and professional use, not consumer use.
- Apps offered to users in the European Economic Area, Switzerland or the UK need the paid services.
- Read the current terms yourself: https://aistudio.google.com/docs/terms
- The key file can be read by other programs running as you, **including the Claude and Codex programs**. Use a key with no billing attached.
- The free quota is limited. Stop also cancels a Gemini request that is still waiting.

## For tinkerers

- `config.json` lists the AIs. Each has a `type` (the kind of AI it is): `cli` runs a command on your computer, `gemini-api` calls Gemini, and `manual` uses paste mode. To add an AI, add an entry.
- For Claude and Codex, the model really used is inside `args` (the list of options passed to the command) (after `--model` or `-m`). The `model` text is only the label you see when hovering over Normal or Advanced. For Gemini, `model` is the real model.
- Restart the app after editing `config.json`.
- `npm test` runs an offline check that every AI sees the others' replies.
- The server only listens on 127.0.0.1 (your own computer) and checks the Host header (the website name your browser sends with each request), so other websites can't drive it.
- If an AI errors, run its command by hand (for example `echo hi | claude -p`) and adjust `config.json`.
