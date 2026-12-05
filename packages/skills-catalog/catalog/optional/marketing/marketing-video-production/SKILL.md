---
name: marketing-video-production
description: Produce short marketing videos end to end, from brief and script approval through voice-over, captions, music, motion graphics, quality gates and delivery, in any language and brand, using the Paperclip media studio or any box with FFmpeg and Remotion.
key: paperclipai/optional/marketing/marketing-video-production
recommendedForRoles:
  - cmo
  - marketing
  - creative-director
  - video-editor
  - designer
tags:
  - marketing
  - video
  - voice-over
  - captions
  - remotion
  - content
---

# Marketing Video Production

Make short marketing videos (Reels, TikTok, Shorts, YouTube, LinkedIn, ads) that match the company's brand and taste, without copying anyone. The workflow is the same for every company; the brand, language, dialect and voice come from configuration, not from this skill.

The full step-by-step playbook, quality gates and tool reference ship with the Paperclip media studio (`integrations/media-studio/STUDIO.md` in the Paperclip repository, `/opt/templates/STUDIO.md` on the studio box). Follow it when you work on the studio. This skill is the portable summary for any agent that plans, briefs, reviews or edits a video.

## When to use

- Someone asks for a video, a reel, an ad, a product demo, a voice-over or captions.
- A campaign (see `marketing-campaign`) needs video assets.
- An existing video needs a new version (v2, v3), a translation, or a different aspect ratio.

## Roles

- **Creative Director** (owns the conversation): first-time setup, style guide, briefs, script approval, review against the style guide, delivery.
- **Video Editor** (owns the file): cutting, captions, music, voice-over, motion graphics, export. Never asks the requester questions directly; writes misses into the notes.
- **Script Reviewer** (optional second opinion on a different model): checks scripts for natural speech in the configured dialect.

One agent can play all three in a small company; keep the order of the steps anyway.

## Company configuration (read first)

Before any script or graphic, read:

- **Studio locale**: `studio-voice locale` on the studio (from `/studio/References/studio-locale.json`): language, dialect, the formal form to avoid, whether vowel marks are required, the lexicon, the default voice and the brand name. Elsewhere, the company's brand or marketing guide.
- **Dialect guide** (`References/DIALECT.md`): writing rules and the owner's corrections. Corrections always win.
- **Style guide** (`References/STYLE-GUIDE.md`): platforms, aspect ratios, lengths, caption style, colours, fonts, music mood, words and visuals to avoid. If it does not exist, do first-time setup before editing anything.

## The workflow

1. **First-time setup (once).** Ask, as one short numbered list: where the videos go, two to five reference videos and what they like in each, languages and captions, brand basics (logo, colours, fonts, things to avoid), music mood, and ideas for later. Download references for study only.
2. **Study the style, never clone it.** Measure cut rhythm, caption style, colour, framing, hook and call to action, music loudness and speech pace. Write the common traits as numbers in the style guide and confirm a five-line summary with the requester.
3. **Brief.** For each request: source files, platform, aspect ratio, length, captions or translation, music, voice, and anything special. One brief per video version.
4. **Script, then approval.** Write short spoken lines in the configured dialect, run the lexicon lint, get a second opinion when a reviewer exists, then send the numbered lines to the requester as a confirmation card. Nothing is voiced before approval. Every correction goes into the dialect guide and, for pronunciation, into an owner fix.
5. **Voice first.** Record the whole script in one take at the right speed, pick the best take, and pass the voice gate (every word heard, pace 115 to 150 words a minute, no long stops, no clipping) before any timing, scene or render starts. Never slow down or cut inside a sentence.
6. **Picture second.** Storyboard first: each line gets a picture that shows the idea, not just words. Build the scenes timed to the voice's word times; pass the screen gate (safe margins, nothing covering text, contrast, every word on screen in time and readable for 0.5 s, no large empty areas).
7. **Sound last.** Add music (owned or properly licensed, ducked under the voice, about -14 LUFS overall, true peak at most -1 dBTP) and light effects without re-encoding the picture.
8. **Review like a critic.** Score each scene 1 to 5 for clarity, picture, motion and fullness; redo anything under 4. The Creative Director checks again against the brief and style guide before sending.
9. **Deliver.** H.264/AAC MP4 with faststart, the SRT next to it, and `NOTES.md` (what was done, music source and licence, skills used, scores). Send short links in a confirmation card ("Your video is ready"); changes come back as a new version, never an overwrite.

## Rules that never change

- References are for study only: never put their footage, music, logo, graphics, catchphrases or creator identity into an export.
- Never download private, paid or login-only content, and never get around a site's protection.
- Never invent features, prices or numbers; use only what the brief says.
- Clone a voice only with the speaker's confirmed permission, and never imitate a public figure.
- Never show keys or bucket credentials; share links come only from the studio's share tool.
- Keep chat replies short, in the requester's language, with no commands, logs or file paths.

## Without the studio

On another machine you need FFmpeg, a speech-to-text tool with word timestamps (for example faster-whisper), Remotion or another code-driven motion tool, and a text-to-speech provider. Keep the same order (script approval, voice, picture, sound), the same gates as checklists, and the same delivery package.
