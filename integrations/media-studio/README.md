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
- `DIALECT.md`, `saudi-lexicon.json`: how voice lines are written for a Saudi dialect.
- `agents/`: the agents' instructions.
- `script-review-brief.md`: what the second script reviewer checks.

## Not here

- Keys, sign-ins and the compose file. Those stay on the server.
- Fish Audio as a Paperclip connection is in `packages/shared/src/app-definitions/fish-audio.json`.
