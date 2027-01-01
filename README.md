# Brioi MCP

Official Model Context Protocol (MCP) server for **[Brioi](https://brioi.com)** — plug flagship AI video (**MAGI-2.5** with 70 multimodal refs, **Seedance 2.6 / 2.5**, **Kling 4.5 Preview**, **Muse Video 2.0**, **PixVerse V7**, **HappyWan**, **Wan 3.0**), image (**Kling Image 4.0 2K–8K**, **Nano Banana 3 1K–8K**, **GPT Image 2.6**, **Seedream 5.5**, **Muse Image 2.0**), audio (**Seed Audio 1.5**, **Gemini 3.8 Flash TTS**), and language models (**Claude 5.6**, **GPT-6.3 Astra**, **Gemini Helium**, **DeepSeek V4.1**, **Qwen3.6**) directly into **Claude, ChatGPT, Codex, and Cursor** on one shared pay-as-you-go balance.

<p>
  <a href="https://claude.ai/customize/connectors?modal=add-custom-connector&amp;connectorName=Brioi&amp;connectorUrl=https%3A%2F%2Fmcp.brioi.com%2Fmcp"><img src="https://img.shields.io/badge/Add%20to%20Claude-D97757?style=for-the-badge&amp;logo=claude&amp;logoColor=white" alt="Add to Claude" height="28"/></a>
  <a href="https://www.npmjs.com/package/@brioi-ai/mcp"><img src="https://img.shields.io/npm/v/%40brioi-ai%2Fmcp?style=for-the-badge&amp;color=CB3837&amp;logo=npm" alt="npm" height="28"/></a>
  <a href="https://registry.modelcontextprotocol.io/v0/servers?search=com.brioi"><img src="https://img.shields.io/badge/MCP%20Registry-com.brioi%2Fmcp-03A10E?style=for-the-badge" alt="Official MCP Registry" height="28"/></a>
  <a href="https://brioi.com/en/mcp/"><img src="https://img.shields.io/badge/Setup%20Guide-111111?style=for-the-badge" alt="Setup Guide" height="28"/></a>
  <a href="https://brioi.com/en/pricing/"><img src="https://img.shields.io/badge/Live%20Pricing-E1A34A?style=for-the-badge&amp;logoColor=111111" alt="Live Pricing" height="28"/></a>
</p>

<!-- mcp-name: com.brioi/mcp -->

## What You Can Generate Inside Claude, ChatGPT & Cursor

Brioi MCP ships with an inline **MCP Apps media preview card** (`ui://brioi/media-card-v1.html`) so generated images, videos, and audio render directly in supported chat clients.

| Seedance 2.6 Video | Muse Video 2.0 (5s clips) | Nano Banana 3 (1K–8K) |
| :---: | :---: | :---: |
| <img src="https://brioi.com/_astro/samples/v1/seedance-2-6-runway.webp" alt="Seedance 2.6 sample frame" width="260"/> | <img src="https://brioi.com/_astro/samples/v1/muse-video-2.0-shibuya.webp" alt="Muse Video 2.0 sample frame" width="260"/> | <img src="https://brioi.com/_astro/samples/v1/nano-banana-3-station.webp" alt="Nano Banana 3 sample output" width="260"/> |
| Cinematic native-audio video<br/>Live rates: `estimate_cost("seedance-2-6")` | Fast B-roll & product motion<br/>Live rates: `estimate_cost("muse-video-2.0")` | Studio product & editorial stills<br/>Live rates: `estimate_cost("nano-banana-3")` |

**Copy-paste starter prompt (after connecting):**

```text
Using Brioi MCP, first estimate the cost for 2 Nano Banana 3 (1K) studio shots of a matte ceramic pour-over kettle and one 5s Muse Video 2.0 clip animating the best shot. Show me the quote before generating.
```

> **Zero-risk start:** All 6 pricing, docs & status tools work at `$0` (no sign-in needed on `/public`). To run paid image/video generation on a brand-new account, top up pay-as-you-go at [`vip.brioi.com/wallet`](https://vip.brioi.com/wallet) or open the bottom-right Support chat on `vip.brioi.com` to claim the **$1 new-user trial credit** (Google sign-in eligible — enough for ~60 Nano Banana 3 1K images or ~20 5s Muse Video 2.0 clips).

## Two Hosted Endpoints (Zero Install)

| Endpoint | Auth | Tools | Best For |
| :--- | :--- | :---: | :--- |
| **`https://mcp.brioi.com/mcp`** | **OAuth 2.1 (browser sign-in)** or `Authorization: Bearer sk-...` | **16 tools** | Full multimodal generation, browser/chat reference media uploads, cost estimation, balance check, docs & status |
| **`https://mcp.brioi.com/public`** | **None (zero auth)** | **6 read-only tools** | Instant live pricing comparison, workload cost estimation, docs search & status check without signing in |

> **Spend-capped OAuth keys:** When you approve browser sign-in on `vip.brioi.com/oauth/mcp`, Brioi automatically creates a dedicated key named `MCP · <client>` with an editable spend cap (default `$10`) and expiry (default 30 days). You can inspect every request, change the cap, or revoke access anytime in [`vip.brioi.com/keys`](https://vip.brioi.com/keys).

## Quick Setup

### One-Line Auto-Installer (Claude Code, Codex, Cursor, VS Code, Windsurf, OpenCode)

```bash
# macOS / Linux
curl -fsSL https://mcp.brioi.com/install.sh | bash
```

```powershell
# Windows (PowerShell 7+, pwsh)
irm https://mcp.brioi.com/install.ps1 | iex
```

### Claude Code

```bash
claude mcp add --transport http --scope user brioi https://mcp.brioi.com/mcp
# Inside Claude Code, run /mcp -> select brioi -> Authenticate
```

### Codex CLI

```bash
codex mcp add brioi --url https://mcp.brioi.com/mcp
codex mcp login brioi
```

### Claude Web / Desktop & ChatGPT

Add a Custom Connector with Remote Server URL **`https://mcp.brioi.com/mcp`** and click Connect to approve OAuth in your browser.

### Local Stdio Mode (Automatic Local File Upload & Download to `~/Downloads/BrioiMedia`)

Run directly via `npx` (`Node >= 20.3`, no global install needed):

```json
{
  "mcpServers": {
    "brioi": {
      "command": "npx",
      "args": ["-y", "@brioi-ai/mcp@latest"],
      "env": {
        "BRIOI_API_KEY": "sk-your-brioi-key"
      }
    }
  }
}
```

Or verify locally with `npx -y @brioi-ai/mcp@latest --self-test` (a standalone zero-dependency bundle is also attached to every [GitHub Release](https://github.com/brioi-ai/brioi-mcp/releases/latest)).

## Tools (16 Remote / 6 Public)

| Tool | Auth | Charge | Purpose |
| :--- | :---: | :---: | :--- |
| `search_models` | Public | Free | Search live Brioi models by modality/vendor/keyword with USD/CNY rates & official reference prices |
| `get_model` | Public | Free | Inspect live parameters, resolutions, durations, pricing & docs for a model |
| `estimate_cost` | Public | Free | Deterministic budget estimator across LLM tokens (w/ cache read), per-second video/audio, token-billed Seedance 2.6 Ark, per-call images & capped image tokens |
| `search_docs` | Public | Free | Search 34+ bilingual (en/zh) Brioi API guides |
| `get_doc` | Public | Free | Read full Markdown documentation by slug |
| `get_service_status` | Public | Free | Live gateway status, active incidents & 24h model availability |
| `start_reference_upload` | OAuth / Key (Remote) | **Free** | Create a sign-in-free browser upload link (`/upload`) for images, videos, or audio from Claude, ChatGPT Mobile, or any remote chat client |
| `get_reference_upload` | OAuth / Key (Remote) | **Free** | Inspect verified files in a specific `upload_session_id` and get `reference_set_id` / `asset:<id>` handles |
| `import_chat_file` | OAuth / Key (Remote) | **Free** | ChatGPT `openai/fileParams` attachment importer with SSRF allowlist, magic-byte validation, dedup, and automatic browser-upload fallback |
| `prepare_upload` | OAuth / Key | **Free** | Programmatic direct-upload presigner with ready-to-run `curlCommand` for shell/IDE clients (check returned TTL fields) |
| `generate_image` | OAuth / Key | Paid | Generate or edit 1–4 images (Nano Banana 3 1K–8K, GPT Image 2.6 w/ GIF, Seedream 5.5, Muse Image 2.0) with `reference_set_id`, `dry_run` & `max_cost_usd` guard |
| `generate_video` | OAuth / Key | Paid | Submit async video jobs (MAGI-2.5 70-ref 1080p audio, Seedance 2.6/2.5, Kling 4.5 + 480p→1080p finalize, Muse Video 2.0, PixVerse V7, HappyWan) with `reference_set_id`, `dry_run` & `max_cost_usd` guard |
| `generate_audio` | OAuth / Key | Paid | Generate speech (Gemini 3.8 Flash TTS) or audio/music/stems/dubbing (Seed Audio 1.5) with `reference_set_id` support |
| `test_chat` | OAuth / Key | Paid | Lightweight non-streaming LLM test message (Claude 5.5, GPT-6.3, Gemini 4, DeepSeek V4, Qwen 4 Max) |
| `get_task` | OAuth / Key | Free | Poll async video/image/audio tasks (and slow `mcp_sync:...` Nano Banana 3 renders on remote MCP) with `wait_seconds` (up to 45 seconds per call). Check billing history for settlement |
| `get_balance` | OAuth / Key | Free | Inspect MCP key remaining cap, spend, expiry & wallet balance (read-only) |

*(Local stdio mode also includes `open_media` to open saved files in `~/Downloads/BrioiMedia/`.)*

## Sand AI MAGI-2.5 (70 Multimodal Refs · 1080p Native Audio)

Call `estimate_cost` or `generate_video` with `model: "magi-2.5"` to render 4–30s 1080p 25fps MP4 videos with synchronized dialogue, Foley SFX, and music across 6 aspect ratios (including `21:9`) using up to **50 images (`JPEG`/`PNG`/`WebP`, no GIF) + 10 videos + 10 audio clips (70 max)**. Reference videos apply a flat **1.6×** multiplier on output seconds only (zero stacked reference-video duration).

- Interactive 6-platform calculator: https://brioi.com/en/tools/magi-2-5-cost-calculator/
- Live 1080p demos & specs: https://brioi.com/en/models/magi-2-5/
- Machine-readable CC-BY 4.0 pricing dataset: https://brioi.com/pricing/magi-2-5.json
- Open-source ComfyUI / n8n / Prompt Cookbook: https://github.com/brioi-ai/awesome-magi-2-5

## Midjourney

Call `generate_image` with `{"model":"mj_imagine","prompt":"a ceramic pear --v 9","aspect_ratio":"3:2"}`. One request creates one four-image grid. You can also pass reference images in `source_urls`. Use `mj-v9` for V9 or specify a version in the prompt, such as `--niji 8`.

Pass the returned `mj:...` ID to `get_task` as `task_id`. A pending task can be checked again without submitting another paid job. To extract a single image, call `generate_image` with `{"model":"mj_upscale","parent_task_id":"mj:...","button":"U2"}`. Choose an available button from U1 to U4 in reading order. This costs one additional call and returns a new task ID.

## Prompt and reference limits

Call `get_model` with the model ID or alias. Its `mediaParameters` includes known limits such as `maxPromptChars`, `maxRefImages`, `maxRefVideos`, `maxRefAudios` and `maxRefFiles`. A missing limit means the API may still apply its own rules. Both `dry_run` and submission check the resolved model before uploading any files.

- [HappyWan and Prime](https://docs.brioi.com/2556108m0.md) accept up to 20,000 characters. [Kling 4.5 Preview](https://docs.brioi.com/2567165m0.md) accepts 22,000, [Kling 4.0 and Flash](https://docs.brioi.com/2555690m0.md) 11,000, and [MAGI-2.5](https://docs.brioi.com/2582492m0.md) / [MAGI-2](https://docs.brioi.com/2552246m0.md) 15,000 (MAGI-2.5 supports up to 50 images, 10 videos, and 10 audio clips; 70 total). [Seedream 5.0 Pro](https://docs.brioi.com/2552235m0.md) requires 3–2,000. MCP counts Unicode code points after trimming surrounding whitespace. It rejects overlong prompts without truncating them.
- Count image paths and URLs together. [GPT Image](https://docs.brioi.com/2552232m0.md) supports 16 references. [Nano Banana Pro and Nano Banana 2](https://docs.brioi.com/2552233m0.md) support 14 and 5 respectively.
- With video references, supply their combined duration in `reference_video_seconds`. Keep `duration` for the output. [HappyWan and Prime](https://docs.brioi.com/2556108m0.md) require at least 2s per input clip and allow up to 45s total. [PixVerse V7](https://docs.brioi.com/2567878m0.md) allows up to 30s total.
- HappyWan and PixVerse V7 charge the same rate for input and output seconds. Prime applies separate rates to the two durations at the output resolution. Estimates use the supplied total and published starting prices. The initial hold and the price for your key group may be higher.
- For Seedance 2.0, 2.5, 2.6, Gemini Omni 1.2 Flash and MiniMax H3, use either strict frames or `reference_files` in one request. Seedance and Gemini Omni require `first_frame` with `last_frame`. MiniMax H3 also accepts a standalone `last_frame`.
- After upgrading a local server, restart it and refresh the client's tool list if it still shows the old 4,000-character limit.

## Development & Verification

```bash
npm ci
npm run check
```

## Links

- MCP Landing & Showcase: https://brioi.com/mcp/
- Live Pricing Table: https://brioi.com/en/pricing/
- API Documentation: https://brioi.com/en/docs/
- Companion Agent Skills & CLI: https://github.com/brioi-ai/skills
- Enterprise Procurement & Team Budgets: https://brioi.com/en/enterprise/

## License

MIT

## Budget and recovery

- Set a dedicated key limit. Preview images, video and audio with `dry_run: true`. The `max_cost_usd` threshold checks the public estimate and blocks unpriced calls. Actual charges depend on group, output and usage.
- For Kling, only a **Kling | Official** 480p draft marked `finalizable` can be upgraded. Check `finalize_before`, then preview `generate_video(finalize_task_id=..., dry_run=true)`. Get approval before confirming with `confirm_high_cost: true`. The one-time 1080p upgrade costs extra.
- Use `get_task` for each ID in `pendingTaskIds` (including `mcp_sync:...` IDs returned automatically when a remote Nano Banana 3 render takes longer than ~40s). Keep `slots` from partial batches. Check unknown submissions in usage history before retrying. Retry only failed or unsubmitted slots. For `delivery_failed` retry retrieval using the original ID where available.
- Cancellation stops further submissions in a batch when received. Already accepted work may still finish and incur charges. HTTP cancellation across requests requires both POSTs to reach the same worker.

## Media model selection

- Choose `wan3.0-video` or `wan3.0-video-prime` for Wan 3.0. Use `happywan` for HappyWan.
- Full `doubao-seedance-*` model IDs for Seedance 2.0, 2.5 and 2.6 use the native Ark task endpoint. Keep the `vid_volc:` prefix when polling. Short `seedance-*` IDs use the standard video endpoint.
- `recraftv4_1_vector` accepts a text prompt and currently requires a square canvas. Static SVG artwork is saved as a .svg file. Preserve the task ID if delivery fails.
- The gateway's public pricing supplements missing image tiers for `gemini-3.1-flash-image` and `gemini-3.0-pro-image`, and missing native video quotes. Estimates use published examples and the higher listed group multiplier when the group is unknown. Actual usage determines the final charge.
