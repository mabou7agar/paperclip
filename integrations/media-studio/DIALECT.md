# Saudi dialect guide (voice-overs and on-screen text)

Read this before writing any Arabic script or on-screen text. The target is natural "white" Saudi Arabic, as people in Riyadh speak it in ads and social media. Not Modern Standard Arabic, and not Gulf, Egyptian or Levantine.

This file starts small on purpose. AI-written dialect is often wrong, so **the owner's corrections below always win** over anything here or anything you assume. Every time someone corrects a line, add it to "Corrections" in the same run, then follow it in all later work.

## How to write
- Short spoken sentences, the way someone would say them out loud. No long formal sentences.
- Address the viewer directly (إنت / تبي / عندك).
- When unsure whether a phrase is natural Saudi, use a simpler, common one. Don't invent slang.
- Brand name: عصارة.

## Common Saudi forms (starting list; corrections below override it)
| Instead of (MSA or other dialects) | Saudi |
|---|---|
| الآن / هلّق / دلوقتي | الحين |
| تريد / بدّك / عايز | تبي |
| ماذا / شو / إيه | وش |
| لماذا | ليش |
| جداً / كتير / أوي | مرّة (before an adjective: مرّة سهل) |
| حسناً / تمام | زين / تمام |
| فقط | بس |
| هكذا / كده | كذا |
| لأنّ / علشان | عشان |
| سوف | بـ (بنساعدك) |

## Avoid
- Egyptian: عايز، إزيك، كده، أوي، دلوقتي.
- Levantine: بدّي، شو، هلّق، كتير، منيح.
- Stiff MSA in speech: سوف، لكي، الذي، إنّ in the middle of a spoken line.
- Mixing dialects inside one script.

## Tashkeel (required for every voiced line)
- Every voice-over line is written with full tashkeel showing Saudi pronunciation, not MSA: وِحْدَة (not واحِدة), الحِين, تِبي, مَرَّة. Short common words (في، من، على) can stay plain.
- The owner approves the marked lines on the Script check card. Corrections to marks go to "Corrections" like any other.
- On-screen text: the same words without marks.
- Known words are corrected automatically from `References/saudi-lexicon.json`, with the owner's fixes on top. `studio-voice lint` lists any words it could not check.

## Pronunciation (for the voice)
- The voice reads text without vowel marks, so dialect words can come out with MSA pronunciation. When a word is read wrongly, add a pronunciation fix: `studio-voice fix <word> <spelling with tashkeel or phonetic spelling>`. Fixes are applied automatically to every later voice-over.
- After voicing, run `studio-voice check <audio> @<script>` and fix lines it flags before export.

## Phrases from the owner's own voice-over (from the owner's own video; examples, not corrections)
- ناوي تصمم...؟ (thinking of designing...?)
- صممه عند عصارة (have it designed with us)
- مهما كان نوعه (whatever its type)
- تقدر تطلق موقعك في دقايق (you can launch in minutes)
- بالعربي والإنجليزي (in Arabic and English)
- والأهم... (and most importantly...)
- كل هذا يبدأ بـ ... ريال فقط (all this starts from only ... riyals)
- جرب النظام مجاناً الآن (try it free now)
- Delivery in that video: confident, brisk, short list beats; mostly clear marketing Arabic leaning to Modern Standard, with light Gulf touches.

## Corrections (owner and Saudi team; newest first)
<!-- Add one line per correction: wrong → right (who, date). Never delete corrections. -->
