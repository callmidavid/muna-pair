# Muna pairing service

A small self-hosted website that pairs a WhatsApp number with the Muna bot and
hosts the resulting session so the bot can download it with a `SESSION_ID`.

It uses [Baileys](https://github.com/WhiskeySockets/Baileys) directly, so the
session files it produces are exactly what the bot expects.

## How it works

1. You enter a phone number on the page.
2. The server opens a Baileys socket and asks WhatsApp for an 8-character
   pairing code.
3. You approve the code in WhatsApp under **Linked devices → Link a device →
   Link with phone number**.
4. When WhatsApp confirms the link, the server completes Baileys' required
   reconnect, saves the auth files, shows a session ID in the form
   `kord_ai-<id>`, and sends that ID to the linked account's own chat.
5. The bot downloads the files from
   `GET /api/files/fetchv2/<id>?apikey=<key>` and writes them to
   `core/session`.

## Requirements

- Node.js 18 or newer
- A phone with WhatsApp installed

## Install and run

```bash
cd muna-pairing
npm install
npm start
```

The server listens on `http://localhost:3000` by default.

Open the site, enter your number with country code (for example
`2348012345678`), and follow the pairing steps.

If WhatsApp closes the connection before showing a code, check the service logs
for the `[pairing] WhatsApp connection closed` entry. It includes the disconnect
status and message to help identify network or WhatsApp-side failures.

After you approve the pairing code, WhatsApp may close the first connection
with status `515` (`restart required`). The service reconnects using the newly
saved credentials before reporting success.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `PUBLIC_URL` | `http://localhost:$PORT` | Public URL printed at startup |
| `DATA_DIR` | `./data` | Directory for temporary auth state and saved sessions |
| `SESSION_API_KEY` | `kordAi.key` | API key the bot must send as `?apikey=` |
| `SESSION_TTL_MS` | 7 days | How long saved sessions are kept |
| `PENDING_TTL_MS` | 15 minutes | How long an unfinished pairing is kept |
| `PAIR_REQUEST_TIMEOUT_MS` | 45 seconds | How long to wait for the code request |

Example:

```bash
PORT=8080 \
PUBLIC_URL=https://pair.example.com \
SESSION_API_KEY='change-me' \
npm start
```

If you change `SESSION_API_KEY`, set the same value in the bot's environment as
`SESSION_API_KEY`. The bot currently sends `kordAi.key` by default (see
`core/sock.js`); if you change the key, update that value in the bot too.

## Point the bot at this server

On the bot:

```bash
SESSION_ID=kord_ai-<id-from-the-website>
KORD_DASH_URL=https://pair.example.com
```

`KORD_DASH_URL` defaults to `https://kordai.tech` when unset, so set it to your
pairing server's public URL.

## API

```text
GET  /api/health
POST /api/pair                     { "phone": "2348012345678" }
GET  /api/pair/:id                 pairing status
DELETE /api/pair/:id               cancel an unfinished pairing
GET  /api/files/fetchv2/:id?apikey=...   files consumed by the bot
GET  /api/session/:id?apikey=...   session metadata (for operators)
```

`/api/files/fetchv2/:id` responds with:

```json
{
  "status": "success",
  "data": {
    "files": {
      "creds.json": { "...": "..." },
      "pre-key-1.json": { "...": "..." }
    }
  }
}
```

## Storage

- `data/sessions/<id>.json` — finished sessions (auth files plus metadata).
- `data/tmp/<id>/` — temporary Baileys auth state while pairing.

Both directories are created automatically and are ignored by git. Sessions
older than `SESSION_TTL_MS` are pruned hourly. The service restricts their
directories to owner-only access and writes saved session files with owner-only
permissions.

Treat `data/sessions` as secrets: anyone with a saved session can act as the
linked WhatsApp account.

## Deploying

### Deploy on Render

1. Create a **Web Service** from this GitHub repository. Use `npm ci` as the
   build command and `npm start` as the start command.
2. Add a persistent disk mounted at `/var/data`, then set `DATA_DIR` to
   `/var/data`. Without a persistent disk, saved sessions are lost when the
   service restarts or redeploys. Render persistent disks require a paid
   instance.
3. Set `PUBLIC_URL` to the service's HTTPS URL and keep
   `SESSION_API_KEY=kordAi.key` so the current Muna bot can download sessions.
   The bot currently hardcodes this key in `core/sock.js`.
4. Open the deployed site, pair your WhatsApp, and set these variables on the
   Muna bot deployment:

   ```text
   SESSION_ID=kord_ai-<id-shown-by-the-pairing-site>
   KORD_DASH_URL=https://<your-pairing-service>.onrender.com
   ```

The pairing service must be publicly reachable over HTTPS for the bot to fetch
the saved session. Use a persistent volume for `DATA_DIR` on any hosting
platform; local/container filesystems may be ephemeral.

Keep the process alive with a process manager, for example:

```bash
npx pm2 start server.js --name muna-pairing
```
