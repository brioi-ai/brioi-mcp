---
name: brioi-mcp
description: Use Brioi MCP (https://mcp.brioi.com/mcp) to search live AI models & real-time pricing, read Brioi API docs, check service status, estimate workload costs, and generate images, videos, audio, and quick LLM tests with wallet guardrails.
---

# Brioi MCP Workflow

When the user asks to compare AI model prices, read Brioi API docs, or generate images, videos, or audio through Brioi:

1. **Discover live models first** — Call `search_models` or `get_model` instead of guessing model IDs or prices from memory. Check `get_model.mediaParameters` for prompt length and reference limits. HappyWan and Prime accept up to 20,000 Unicode characters. Preserve the full prompt and use `dry_run` to check it before uploading files.
2. **Quote before spending** — Before submitting video jobs (`generate_video`), 4K/8K images, or multi-image batches, call `estimate_cost` (or pass `dry_run: true`) and confirm the USD/CNY estimate with the user. max_cost_usd applies to estimates. Use a dedicated key limit for spend control. High-cost requests require explicit `confirm_high_cost: true`.
   - For video references on HappyWan, HappyWan Prime or PixVerse V7, pass the combined input seconds as `reference_video_seconds` to both tools. Keep `duration` for the output. Use actual clip lengths. HappyWan and Prime require at least 2s per clip and allow 45s total. PixVerse V7 allows 30s total.
3. **Upload local references cleanly** —
   - In remote chat clients (Claude, ChatGPT Mobile, or when attachment import fails): call `start_reference_upload` to share a sign-in-free browser upload link, wait for the user to confirm, call `get_reference_upload(upload_session_id)`, and pass `reference_set_id` (or `asset:<id>`) into `generate_image` / `generate_video` / `generate_audio`.
   - In ChatGPT with composer attachments: call `import_chat_file` first; if it returns a fallback upload link, share it with the user and never silently drop missing files into text-only generation.
   - In shell/IDE remote clients (`Claude Code`, `Codex`, `Cursor`): call `prepare_upload(content_type, size, filename)` and run its returned `curlCommand`, then pass `publicUrl` (check returned TTL fields).
   - On local stdio (`npx -y @brioi-ai/mcp@latest`), pass local file paths directly; the server uploads them automatically via `/v1/media/upload` and saves finished outputs to `~/Downloads/BrioiMedia/`.
4. **Poll long-running video/audio/image tasks** — `generate_video` and `seed-audio-1.5` return a prefixed `task_id` immediately (`vid:...`, `vid_volc:...`, `aud:...`). Slow `nano-banana-3` renders on the remote MCP server also automatically yield recoverable `mcp_sync:...` task IDs after ~40s so client timeouts never lose paid images. Call `get_task(task_id, wait_seconds=30)` until `status` is `completed` or `failed`. For images poll each `pendingTaskId`. On partial or delivery_failed, keep accepted IDs and successful outputs. Confirm billing separately before retrying. Cancellation cannot recall accepted jobs.
5. **Kling 4.5 2-stage workflow** — Use a Kling | Official key. Inspect the 480p draft and check finalizable and finalize_before. Preview the separate 1080p cost with `generate_video(finalize_task_id=..., dry_run=true)` and ask before setting confirm_high_cost for this one-time upgrade within 24 hours.
6. **Check balance safely** — Use `get_balance` to inspect the MCP key's remaining spend cap and wallet balance. Never ask the user to paste raw secrets into chat if OAuth is available.
7. **Midjourney** — Use `generate_image` with `mj_imagine` for one four-image grid per call. For V9 select `mj-v9` or append `--v 9` to the prompt. Poll each `mj:...` ID with `get_task`. Only when the user wants a single tile, quote the separate `mj_upscale` cost and call `generate_image` with that model, the completed `parent_task_id` and an available `button` (U1–U4). Poll the new ID.

Use the complete `doubao-seedance-*` ID for native Ark video and retain the `vid_volc:` task prefix. Short Seedance IDs use the standard video API. Wan 3.0 uses `wan3.0-video` or `wan3.0-video-prime`. Recraft V4.1 Vector uses `recraftv4_1_vector` for square text-to-SVG requests only. Ask before changing a requested aspect ratio. Verify size-specific Gemini image quotes before submission.
