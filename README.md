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

## Cloud backup (optional)

**What it does.** It copies your chats, in the background, to a small online database that you own (at Turso, a database service). If this Mac is lost or broken, your chats are still there. It is off unless you set it up, and it never runs in demo mode.

**It is encrypted on this Mac first.** Each chat is locked with a secret key before it leaves your computer. Turso only ever stores scrambled data and cannot read your chats or their names.

**What Turso can still see.** Encryption hides what is in your chats, but not that they exist. Turso can still see when backups happen, how big they are, how many chats you have, which backups belong to the same chat (without knowing which chat it is), and when you are active. A malicious or compromised Turso could also withhold backups or hand back an older copy (a roll-back). The app checks that the newest backup is still there and still opens, and tells you if it is not, but it cannot force the service to keep your data. When you create the database token, scope it to this one database only, so it cannot touch anything else in your Turso account.

**The recovery code.** When you turn backup on, the app shows a recovery code in a box. It is the key to your backup, written in letters and numbers. **Save it outside this Mac** (a password manager or a printed page). Copying it leaves the code on your clipboard, so paste it into your password manager and then copy something else. If you lose both the code and this Mac, your backup cannot be opened by anyone, including you. The app asks you to type the code back before backing up starts, so you know you saved it correctly. Until you have typed it back, **Show my recovery code again** shows the same code (it never makes a new one if you click twice, open a second tab, or lose the first view). Once you have confirmed it, it is never shown again.

**Set up, step by step**
1. Create a free personal database at Turso, and create a database token for it (a secret password for that database).
2. In Terminal, in the Round Table folder, run `node setup-backup.js`. Paste the database address, then the token (it is hidden as you type). This saves a private file at `~/.config/round-table/turso.json`.
3. Quit and open Round Table again.
4. Open **Backup**, choose **Turn on encrypted backup**, and save the recovery code outside this Mac.
5. Type the recovery code back to confirm. The first backup then runs, and the app tests that it can read it back. Until that test passes, the app does not say it passed.

**How it behaves**
- A chat is saved about 30 seconds after you stop changing it, and at most once every 10 minutes per chat. The app also checks everything shortly after it starts, every hour, and once a day. Unchanged chats are skipped. When you quit, waiting chats are saved if there is time.
- If you are offline, the app says "Waiting for connection". If Turso itself has a problem, it says "Turso had a problem, will retry". Either way it keeps trying quietly, waiting longer between tries (up to an hour). One chat that cannot be saved waits on its own and does not hold up the others. A chat over 20 MB is not uploaded, and the app tells you. Your chats on this Mac are never affected.
- **Checks.** After start-up and after each full check, the app confirms that the newest backup still exists and opens with your key. If the cloud copy turns out to be empty, your chats are uploaded again and you are told; when that finishes the note changes to "Your chats were uploaded again." and clears itself. If the key on this Mac does not open the cloud copy, you get a warning ("Your backup key does not match the cloud copy"), the restore test is no longer shown as passed, and new backups pause until you type your recovery code. The pause is remembered if you restart the app, and the key is also checked against the cloud copy before the first backup after every start, so nothing is written with a wrong key. Typing the code that is already on this Mac, or **Back up now**, checks again and clears the pause if the cloud copy opens. When you type a code from another Mac, the app looks through up to 500 of your newest cloud backups for one it opens. **This warning cannot be dismissed.** It stays, with the recovery code box right under it, until the key is fixed, and "Last backed up" is not shown while backups are paused. Only reminders (such as size reminders) have a Dismiss button.
- **Nothing is deleted automatically**, here or in the cloud. Deleting a chat on this Mac does not delete its backups.
- **Restore from cloud** lists the **latest backup of each chat**, newest chat first, ten at a time. Choose **Show more** to reach older chats. Backups that are too large or cannot be opened are skipped instead of breaking the list. Restoring adds a **new** chat. It never replaces a chat you have and never switches the chat you are in.
- **Size reminders.** The app tells you, once, when your saved chats pass 200 MB on this Mac, when the cloud copy passes 1 GB, when this Mac has less than 10 GB free, or when backups use more than 5 million database writes in a month. You can dismiss a reminder. It returns if the number grows by another 25% (or free space shrinks by 25%), or after 30 days.
- **Turso and Supabase.** Turso was acquired by Supabase in October 2026 ([source](https://supabase.com/blog/supabase-is-acquiring-turso)). The service continues, but check their current terms and privacy policy before you rely on it.
- **Wiped database.** If the cloud database is emptied or recreated while the app runs, the next backup creates the tables again by itself, with no restart needed.
- **Free plan.** Plan limits change. Check Turso's pricing page for the current numbers.

**Limits**
- On a **new Mac**, set up with `node setup-backup.js` using the same database, then type your recovery code in the box under **Turn on encrypted backup**. The app only accepts it if it really opens a backup in your cloud copy, and then you can use **Restore from cloud**. If the cloud copy is empty there is nothing to connect to, and you turn backup on instead. If the cloud already holds backups and this Mac has no key, **Turn on encrypted backup** refuses and tells you to use the recovery code instead, because a new key would make those backups unreadable.
- **Starting over on a Mac that still has chats.** If you delete both the key and the backup state file on a Mac that still has local chats, the app makes a new key and uploads those chats again as new snapshots, so the cloud will hold duplicates of them. Nothing is deleted automatically, here or in the cloud.
- **Old keys are kept.** When a typed recovery code replaces the key on this Mac, the previous key is saved first (a private file `backup-key.prev` next to the key file, or a second Keychain item named `backup-key-prev`). The app never deletes these; remove them yourself once you no longer need them. The key is read once when the app starts, so replace it by using the recovery box, not by editing the file while the app runs.
- **A key store the app cannot read.** If the Keychain refuses or a stored key is damaged, the app stops with an error and leaves it untouched instead of making a new key.
- Automatic backup is not available in demo mode (`npm run demo`): the section is hidden.
- Your token and key stay on this Mac (the key in the macOS Keychain, or in a private file if the Keychain is not available). They never go in GitHub.

**Troubleshooting**
- **The Automatic backup section says "Cloud backup is not set up":** the settings file does not exist yet. Follow the steps shown there (run `node setup-backup.js`), then restart.
- **"Settings file is readable by other users":** run `chmod 600 ~/.config/round-table/turso.json`.
- **"Waiting for connection" or "Turso had a problem, will retry":** the app will retry by itself. Check your internet, or Turso's status page. Open **Details** under a message to see the exact text the app received.
- **"The database refused the token":** make a new token at Turso and run `node setup-backup.js` again.
- **"The backup key was not found on this Mac":** type your recovery code in the box that appears in the section to bring the key back.
- **"Your backup key does not match the cloud copy":** the key on this Mac is not the one the backups were made with, or this is a different database. Type your recovery code in the box shown with the warning. Nothing new is written with the wrong key, and the warning cannot be dismissed.
- **Chats not restored:** you may already have 1000 chats. Delete some and try again.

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
