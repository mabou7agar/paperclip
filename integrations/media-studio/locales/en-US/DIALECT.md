# Voice and copy guide (American English)

Read this before writing any script or on-screen text. The target is natural, conversational American English, the way a confident presenter talks in a short social video.

This file starts small on purpose. **The owner's corrections below always win** over anything here or anything you assume. Every time someone corrects a line, add it to "Corrections" in the same run, then follow it in all later work.

## How to write
- Short spoken sentences. One idea per sentence. Contractions are fine (you're, it's, we'll).
- Address the viewer directly ("you").
- Plain words over jargon. No buzzwords the brand would not say out loud.
- Brand name: written as `brandName` in `References/studio-locale.json` (run `studio-voice locale`).

## Avoid
- Long lists read out in one breath.
- Claims, prices or numbers that are not in the brief.
- Slang the brand guide does not allow.

## Pronunciation (for the voice)
- When the voice reads a word wrongly (names, acronyms, product terms), add a fix: `studio-voice fix <word> <phonetic spelling> --by agent`. The owner's own fixes use `--by owner` and always win.
- After voicing, run `studio-voice check <audio> @<script>` and fix lines it flags before export.

## Phrases from the owner's own voice-over (examples, not corrections)
<!-- When the owner shares a video in their own voice, list typical phrases here and describe the delivery. -->

## Corrections (owner and team; newest first)
<!-- Add one line per correction: wrong → right (who, date). Never delete corrections. -->
