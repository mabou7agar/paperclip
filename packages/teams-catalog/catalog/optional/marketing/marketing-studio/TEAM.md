---
name: Marketing Studio
description: Optional marketing team that plans campaigns and produces short marketing videos in any language and brand, with a Creative Director, Video Editor, Script Reviewer and Campaign Manager, a marketing project and a weekly campaign review.
schema: agentcompanies/v1
slug: marketing-studio
category: marketing
key: paperclipai/optional/marketing/marketing-studio
manager: agents/creative-director/AGENTS.md
includes:
  - agents/video-editor/AGENTS.md
  - agents/script-reviewer/AGENTS.md
  - agents/campaign-manager/AGENTS.md
  - projects/marketing/PROJECT.md
defaultInstall: false
recommendedForCompanyTypes:
  - marketing
  - agency
  - startup
  - ecommerce
  - education
tags:
  - marketing
  - video
  - campaigns
  - content
requiredSkills:
  - paperclipai/optional/marketing/marketing-video-production
  - paperclipai/optional/marketing/marketing-campaign
  - paperclipai/bundled/paperclip-operations/request-intake
---

# Marketing Studio

A reusable marketing team for any company. Nothing in it names a brand, language or market: those come from the company's brand guide and, for video, the media studio's locale (`integrations/media-studio/locales`).

## Contents

- `Creative Director` — owns the conversation with the requester: style guide, video briefs, script approval, review and delivery. Uses `marketing-video-production` and `marketing-campaign`.
- `Video Editor` — edits and exports videos from briefs, through the voice and screen gates. Reports to the Creative Director.
- `Script Reviewer` — second opinion on scripts for natural speech in the configured dialect. Best on a different model from the Creative Director.
- `Campaign Manager` — plans campaigns, keeps the content calendar, briefs assets, tracks launch and reports results. Files product changes a campaign needs through `request-intake`.
- `marketing` project — campaigns, assets and the weekly campaign review.

## Running videos on the media studio

The Creative Director and Video Editor work best on the Paperclip media studio container (`integrations/media-studio`): FFmpeg, Whisper, Remotion, Hyperframes and the Fish Audio voice tools, with the quality gates built in. Set `STUDIO_LOCALE` and `STUDIO_BRAND_NAME` on the container and connect both agents to it over SSH. Without the studio, they follow the same workflow with whatever tools their environment has.
