# Round Table Chat

One window where Claude, ChatGPT (via Codex) and other AI models see each other's replies. You need your own accounts for the AI tools you use. The app itself does not require any API keys, and each company's plan limits and terms apply. It needs Node.js 18 or newer and no other add-on packages. Gemini is optional, with your own API key.

![Round Table Chat: Claude and Codex answer a question, then react to each other](docs/screenshot.png)

*A real capture of the app: Claude and Codex answer one question, then read and react to each other.*

## Before you use this (please read)

Some words used on this page:
- **Terminal**: a Mac app where you type commands as text.
- **Subscription** (or plan): your account level with an AI company, free or paid. It sets how much you can use.
- **API key**: a secret code that lets a program use an AI company's service. It is separate from your normal login. Keep it private.

What to know:
- **This is an independent hobby project.** It is not affiliated with, endorsed by, or sponsored by Anthropic, Google, OpenAI or the maker of Muse. Claude, Gemini, Codex and ChatGPT are trademarks of their owners.
- **You use your own accounts.** You must follow each company's terms and usage limits. Messages you send count against your plan's limits. The app does not collect or store your Claude or ChatGPT login.
- **Claude:** the app runs the official, unchanged Claude Code program on your computer. Anthropic's documents let people sign in to Claude Code with their own subscription. They also say app developers may not send requests through users' Free, Pro or Max subscription logins on the users' behalf. It is **not clear** whether using a subscription through another app like this one is allowed. Anthropic's consumer terms restrict automated access without an API key or clear permission. The documented safer path is an API key from Anthropic (paid, and separate from your subscription). If you are unsure, ask Anthropic. Read: [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance), [consumer terms](https://www.anthropic.com/legal/consumer-terms), and [commercial terms](https://www.anthropic.com/legal/commercial-terms) (products that run Claude Code may fall under these).
- **Codex:** there is similar uncertainty when you sign in with ChatGPT. OpenAI recommends API keys when programs, not people, run Codex. Read: [Codex sign-in](https://learn.chatgpt.com/docs/auth) and [OpenAI terms of use](https://openai.com/policies/terms-of-use/).
- **API keys for Claude Code or Codex:** if you want to use one, set it up in that tool by following its official instructions. Never enter it in this app.
- **Gemini:** on the free tier, your conversation may be used to improve Google products and may be read by people. See [Before you use a Gemini key](#before-you-use-a-gemini-key).
- **Privacy:** answers can include personal details (for example, your town) from the AI tools' saved memory. Check before you share screenshots.

This notice is information, not legal advice. Terms change. Checked November 2026.

## Quick start (Mac)
1. Install [Node.js](https://nodejs.org), a free program this app needs to run. Choose the LTS (long-term support) version.
2. Install and log in to the AI tools you want to use: Claude Code and/or Codex. These are separate programs from the companies. To start one, open Terminal, type `claude` or `codex`, and press Enter. See "How agents connect" below.
3. [Download this repo as a ZIP](https://github.com/trashthejay/round-table-chat/archive/refs/heads/main.zip) and unzip it (double-click the ZIP file).
4. In the unzipped folder, double-click the file **Install on Mac.command**. A Terminal window opens and builds the app for you. The first time, macOS may block it: right-click the file, choose **Open**, then **Open** again.
5. Open **Round Table Chat** from the folder that appears (drag it to your Dock). The chat opens in your web browser. To stop it, right-click the app's Dock icon (or click it with two fingers) and choose **Quit**. Your browser stays open. Keep the unzipped folder where it is, because the app runs from it.

Not on a Mac, or prefer to type commands? In a terminal, go to the project folder, run `npm start`, and open http://127.0.0.1:3737 in your browser (see "Run" below).

## Run
These commands are typed in a terminal.
```
cd round-table
npm test          # offline check that every agent sees the others' replies
npm run demo      # try the UI with fake agents
npm start         # real agents, then open http://127.0.0.1:3737
PORT=3811 npm start   # same, on another port
```

## Launch like a Mac app
- Run `bash scripts/make-mac-app.sh`. It builds `~/Applications/Round Table Chat.app`.
- Double-click the app. It shows in the Dock, starts the server and opens http://127.0.0.1:3737. Clicking the Dock icon again reopens the page.
- Quitting the app (right-click its Dock icon, then **Quit**) stops the server. If a server was already running on port 3737, the app just opens the page and leaves that server alone.
- Server output goes to `~/Library/Logs/RoundTableChat.log`.
- The first time, macOS may ask permission to access the Desktop folder (the project lives under `~/Desktop`). Click Allow.
- If you move the project folder or node, run the script again.
- The app icon comes from `assets/icon-1024.png` and is applied when you run the script.

## Before you send your first message
All AIs start **on**. The participants button under the message box shows who is on, and "(Adv)" marks Advanced. Click it to open a panel with an on/off switch and a Normal or Advanced choice for each AI, then press **Done**. Turn off any you aren't using, or the room will wait on them.
- Turn off **Muse** unless you plan to paste a reply by hand (see the warning below).

The page remembers who was on, so you only need to turn Muse off once. **Gemini** has no seat until you set it up (see below).

## How agents connect (config.json)
- **Claude**: `claude -p` (Claude Code headless, uses your existing login). Run `claude` once to log in.
- **Codex (ChatGPT)**: `codex exec` (OpenAI Codex CLI, sign in with your ChatGPT account). Install with `npm i -g @openai/codex`, then run `codex` once to log in. It runs with `-s read-only`, so it can't change files or run write commands from the chat room. Tested with a free ChatGPT account; your plan's usage limits still apply.
- **Gemini** (optional): the Gemini API with your own key. See "Add Gemini" below. The models are set under `"modes"` in `config.json`.
- **Muse**: no CLI, so it uses paste mode. See the warning below.
- To add another agent, add an entry to `config.json`. `"type": "cli"` runs any command that takes a prompt; `"type": "gemini-api"` calls the Gemini API; `"type": "manual"` uses paste mode.

## Normal and Advanced modes
Claude, Codex and Gemini each have two modes. Muse has none, because you paste its replies yourself.

- **Normal** is the default and uses a quicker, lighter model.
- **Advanced** uses a stronger model (and, for Claude and Codex, more thinking effort). It is slower and may reach your plan's usage limits sooner.

You choose the mode for each AI, and it stays the same for every turn of that message.

**This is a change:** before, Claude and Codex each used their own tool's default model. Now Normal picks **Sonnet** (Claude) and **GPT-5.6 Luna** (Codex), both at **low** effort.

To go back to each tool's own default, open `config.json` and, in the `"normal"` mode for Claude and for Codex, make the list empty: `"args": []`. Keep the `"normal"` entry itself. You can also change its `"model"` text to `Default`, so the hover label stays correct. Then restart the app.

### Changing the models
The settings are under `"modes"` in `config.json`:
- **Claude and Codex:** the model really used is the one inside `"args"`. It is the word after `--model` (Claude) or `-m` (Codex). Here `"model"` is only the label you see when you hover over the Normal or Advanced button. Change both, so the label matches.
- **Gemini:** `"model"` is the model really used.

Restart the app after editing. Companies rename and retire models, so these names may change. Free accounts may not have every model: if an AI fails in one mode, try the other, or change the model as above.

## Add Gemini (optional)
Read the warnings below first.

1. Create a key at https://aistudio.google.com/apikey. The free tier needs no billing account.
2. Save it in a file (paste these lines into Terminal; this is for zsh, the Mac default):
   ```
   mkdir -p ~/.config/round-table && read -s "k?Paste your Gemini key, then press Enter: " && [[ -n "$k" ]] && (umask 077; print -r -- "$k" > ~/.config/round-table/gemini-key && chmod 600 ~/.config/round-table/gemini-key); unset k
   ```
   If you press Enter without pasting anything, nothing is saved and an existing key file is kept.
3. If the current history is sensitive, press **Clear** first. Selecting Gemini also sends earlier messages (recent history, about 24,000 characters), and a new seat starts on.
4. Restart the app, and if **Gemini** is off, turn it on in the participants panel.

The key is read only from that file (a `GEMINI_API_KEY` environment variable is ignored). Without it, Gemini does not appear in the room. To turn Gemini off again, delete the file and restart.

## Warnings

### Before you use a Gemini key
- Selecting Gemini sends your new message **and earlier ones, including other agents' replies** (recent history, about 24,000 characters). A new seat starts on, so press **Clear** first if the history is sensitive.
- On the free tier, what is sent is used to improve Google products and may be read by human reviewers. Don't enter sensitive or personal information.
- You must be 18 or older.
- Google's terms describe the API as being for developers and professional use, not consumer use.
- Apps offered to users in the European Economic Area, Switzerland or the UK need the paid services.
- Read the current terms yourself: https://aistudio.google.com/docs/terms
- The key file is readable by other programs running as you, **including the Claude and Codex agents**. Use a key with no billing attached.
- The free quota is limited. When you reach it, Gemini shows an error until the quota resets.


### Muse makes the room wait for you
Muse has no CLI, so the room cannot get its reply by itself. When Muse is selected, a paste card appears **inside the conversation**, with a prompt for you to copy into another chat (ChatGPT, Perplexity, anything) and a place to paste the reply back.
- Nothing else can run until you press **Send reply to room** or **Skip**. If the page looks stuck, scroll to the paste card, or press **Stop**.
- If you only want the CLI agents, turn Muse off.
- Free-plan chats such as Perplexity have no command-line tool for this, so Muse is the way to include them.

## Using it
- Enter sends your question. Shift+Enter adds a new line.
- "How many turns?" has three choices: everyone answers once; answer, then react to each other; answer, react, then react again. In the first turn everyone answers in parallel. In later turns each agent in turn sees the whole transcript and responds to the others (capped at 5).
- `@Claude`, `@Codex`, `@Gemini` (once set up), `@Muse` in a message sends it only to those agents. The mention must stand on its own (an email address doesn't count). A mention can't switch on an AI: if you mention one that is off, turn it on first, or the message is not sent.
- Any agent that fails shows a friendly "couldn't answer" notice in the conversation; click Details to see the technical error. The room carries on with the others.
- Stop cancels remaining turns and any Gemini request still waiting. The transcript is saved to `transcript.json`. Clear resets it.

## Notes
- The server listens on 127.0.0.1 (your own computer) only, rejects non-JSON POSTs, and only answers requests addressed to `127.0.0.1` or `localhost` on its port, so other websites can't drive it.
- CLI flags can differ by version. If an agent errors, run its command by hand (e.g. `echo hi | claude -p`) and adjust `config.json`.
- Privacy: the Claude and Codex command-line tools may use your own saved memory and settings, so a reply can mention personal details (for example, your city). Read replies before you share a screenshot or a conversation.
- Claude is started without any tool restrictions in `config.json`. Codex runs read-only. If you share this app with others, consider adding Claude's tool-restriction flags.
- Not built yet: browser automation for Muse (fragile, and may conflict with the site's terms) and a Telegram bridge.
