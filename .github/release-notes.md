A test build of the Meeting Highlighter Mac app: a live transcript of your call, transcribed on your Mac, where you flag moments and get AI answers and drafts during the meeting. See the [README](https://github.com/RuikunWang506/meeting-highlighter#readme) for what it does.

**This build is not signed with an Apple Developer ID or notarized**, so macOS blocks it the first time. It's meant for people comfortable approving an app themselves. A signed release will follow.

### Requirements

- A Mac with Apple silicon (M1 or later) and **macOS 26** or newer
- An AI provider: an Anthropic API key, any Anthropic-compatible API, or a local model through Ollama. The app starts with a `fake` provider, so you can try it at no cost.
- For Share: a free [ngrok](https://ngrok.com) account (`brew install ngrok`, then `ngrok config add-authtoken <token>`)

### Install

1. Download `Meeting-Highlighter-<version>-arm64.dmg` below and open it.
2. Drag **Meeting Highlighter** to **Applications**.
3. Open it from Applications. macOS says it can't verify the app: click **Done**.
4. Open **System Settings › Privacy & Security**, scroll down to **Security**, and click **Open Anyway** next to Meeting Highlighter. Confirm with your password or Touch ID, then click **Open Anyway** again.

You only do this once. If you prefer Terminal, step 3 and 4 can be replaced by:

```sh
xattr -dr com.apple.quarantine "/Applications/Meeting Highlighter.app"
```

### First start

- Choose **Meeting Highlighter › Open Settings File**, set `AI_PROVIDER` and `AI_API_KEY`, then **Meeting Highlighter › Restart**.
- The first time you start capture, macOS asks for **Microphone** and **System Audio Recording** permission.
- Your data (database, transcripts, recaps, logs) stays in `~/Library/Application Support/Meeting Highlighter/`.

### Check the download (optional)

```sh
shasum -a 256 -c SHA256SUMS.txt
```

run in the folder with the downloaded `.dmg` and `SHA256SUMS.txt`, should print `OK`.
