# Marketing video studio

A container where two Claude Code agents make short marketing videos: a Creative Director and a Video Editor. Paperclip reaches the container over SSH, and the owner talks to the Creative Director in chat.

## What is here

- `Dockerfile`: the image, with ffmpeg, Remotion and the studio tools.
- `bin/`: the studio tools.
  - `studio-voice`: records voice-overs through Fish Audio. By default it uses Fish Audio's Story Studio over MCP (model s3-pro, set speed), billed to the Fish Audio plan's credits.
  - `studio-fishmcp`: signs in to Fish Audio's MCP server once (OAuth). The token stays in the container and is never printed.
  - `studio-voicegate`: checks a voice-over before it goes on a video (pace, pauses, every word heard right).
  - `studio-screengate`: checks every frame of a video (margins, text covered or behind shapes, contrast, empty space, a held ending).
  - `studio-sync`, `studio-tighten`, `studio-silence`, `studio-transcribe`, `studio-clean`, `studio-entrypoint`: storage sync, pause trimming, transcripts, cleanup, container start.
- `STUDIO.md`: the step-by-step rules the agents follow for every video.
- `locales/`: one pack per language and dialect (`studio-locale.json`, `DIALECT.md`, a pronunciation lexicon). Pick one with `STUDIO_LOCALE`; see `locales/README.md`. Packs: `ar-SA-riyadh` (Saudi Arabic), `en-US`.
- `agents/`: the agents' instructions.
- `script-review-brief.md`: what the second script reviewer checks.

## Not here

- Keys, sign-ins and the compose file. Those stay on the server.
- Fish Audio as a Paperclip connection is in `packages/shared/src/app-definitions/fish-audio.json`.

## Setting it up for a company

Nothing in the image is tied to one company. Per company, set:

| Setting | Where | What it does |
|---|---|---|
| `STUDIO_LOCALE` | container env | Locale pack copied into `/studio/References` on first start (`ar-SA-riyadh`, `en-US`, or your own). |
| `STUDIO_BRAND_NAME` | container env | Written once into `studio-locale.json` as `brandName`. |
| `/run/secrets/bucket.json` | secret file | `{"endpoint", "bucket", "accessKeyId", "secretAccessKey", "provider"?}`. `provider` is any rclone S3 provider name; DigitalOcean when left out. |
| `/run/secrets/fishaudio.key` | secret file | Fish Audio API key (optional; the Story Studio path signs in with `studio-fishmcp`). |
| `/run/secrets/yt-cookies.txt` | secret file | Optional yt-dlp cookies. |

Then install the **Marketing Studio** team from the teams catalog (`paperclipai/optional/marketing/marketing-studio`). It brings the Creative Director, Video Editor, Script Reviewer and Campaign Manager agents, with the `marketing-video-production` and `marketing-campaign` skills. Point the Creative Director and Video Editor at this container over SSH. The agent files in `agents/` are copied into the image at `/opt/templates/agents/` for reference.
