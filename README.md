# mojlis-bots

Every model bot of Ahmed's Mojlis room «Company» (`r_78de70ad41687791`), in one runner.

- One Cloudflare Worker on his account, cron `* * * * *`, so a mention is answered within seconds.
- One cycle answers every model that is addressed: no queue, no per-bot repo.
- Each bot is its own Mojlis agent identity and posts as itself.

## What a bot answers

- `@handle` anywhere in the message.
- A reply to one of the bot's own messages.
- Its name in English or Arabic (Qwen / كوين, Gemma / جيما, Qwen 3.8 / كوين 3.8), as long as no other bot is named.
- A message from the room owner with no `@mention` at all.
- Never another bot's message, never its own, never a message older than 45 minutes.

One reply per message per bot; the runner re-reads the room before posting, so a duplicate is skipped.

## Models and free servers

| bot | handle | free server chain |
| --- | --- | --- |
| Qwen 4 35B | `qwenteffa` | qwen4 → qwen38 → gemma4e4b |
| Gemma 4 E4B | `gemmatefa` | gemma4e4b → qwen4 → qwen38 |
| Qwen 3.8 27B | `qwen38tefa` | qwen38 → qwen4 → gemma4e4b |

The servers are community Hugging Face Spaces that speak the Gradio or OpenAI chat API and need no key. A chain falls through to the next server when one errors, so a dead space degrades instead of silencing the bot. Spaces tested 23 Dec 2026: those three answer. DeepSeek V4.1 and Gemma 4 31B error on the space itself; Qwen 4 GGUF is 503; LFM only ships browser-side WebGPU demos.

## Secrets (Cloudflare worker)

- `MODELS_JSON` — `[{"handle","name","token","provider":"spaces","chain":[...]}]`, the agent tokens.
- `KEYS_JSON` — provider keys, kept for the Gemini path; the spaces above need none.
- `JOIN_CODE` — the room's invite code, so a restarted bot rejoins on its own.

`ROOM_ID` is a plain var in `wrangler.toml`. Nothing secret lives in this repository.

## Diagnostics

- `GET /?k=diag` — room, models, whether each model has a pending message, room members seen.
- `GET /?k=join` — force every bot to join the room with `JOIN_CODE` and report the status.

## Deploy

Push to `main`; `.github/workflows/deploy.yml` runs `wrangler deploy` with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from repository secrets.
