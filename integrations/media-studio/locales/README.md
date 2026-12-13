# Studio locales

A locale pack tells the marketing studio which language and dialect to write and voice in. Every company picks one; nothing in the studio tools is tied to one company or language.

| Pack | Language | Vowel marks required |
|---|---|---|
| `ar-SA-riyadh/` | Saudi Arabic (Riyadh, "white" dialect) | yes (tashkeel) |
| `en-US/` | American English | no |

## Files in a pack

- `studio-locale.json`: what the tools read (`studio-voice`, `studio-voicegate`).
  - `language`: Whisper and Fish Audio library language code (`ar`, `en`, `fr` ...).
  - `ttsLanguage`: Fish Audio speech language tag (`ar-SA`, `en-US` ...).
  - `dialect`, `standardForm`: used in the reviewer prompts ("a word said the `standardForm` way instead of the `dialect` way").
  - `requireMarks`: `true` only for scripts that must carry vowel marks (Arabic tashkeel). `false` for most languages.
  - `lexicon`: path of the pronunciation lexicon in `/studio/References`.
  - `defaultVoice`: saved voice name used when no voice is named.
  - `brandName`, `sampleText`: the company's brand and a branded sample line for `studio-voice samples`.
- `DIALECT.md`: writing rules the agents read before any script; the owner's corrections go at the end.
- A lexicon JSON (`word -> how it is said`). Owner fixes always win over it.

## Choosing a pack

Set `STUDIO_LOCALE` on the studio container (for example `STUDIO_LOCALE=en-US`) and optionally `STUDIO_BRAND_NAME`. On first start the entrypoint copies the pack into `/studio/References/`. It never overwrites files that are already there, so the owner's corrections are kept. Run `studio-voice locale` to see what is in use.

With no `studio-locale.json` the tools keep their original Arabic (Saudi) defaults, so an existing studio keeps working unchanged.

## Adding a language

1. Copy `en-US/` to a new folder named after the locale (for example `fr-FR/`).
2. Edit `studio-locale.json` and `DIALECT.md` for that language. Set `requireMarks` to `false` unless the script must carry vowel marks.
3. Start the studio with `STUDIO_LOCALE=<folder>`.
