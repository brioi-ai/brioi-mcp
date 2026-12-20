---
name: brioi-mcp
description: Use Brioi MCP (https://mcp.brioi.com/mcp) to search live AI models & real-time pricing, read Brioi API docs, check service status, estimate workload costs, and generate images, videos, audio, and quick LLM tests with wallet guardrails.
---

# Brioi MCP Workflow

When the user asks to compare AI model prices, read Brioi API docs, or generate images, videos, or audio through Brioi:

1. **Discover live models first** — Call `search_models` or `get_model` instead of guessing model IDs or prices from memory.
2. **Quote before spending** — Before submitting video jobs (`generate_video`), 4K/8K images, or multi-image batches, call `estimate_cost` (or pass `dry_run: true`) and confirm the USD/CNY estimate with the user. High-cost requests require explicit `confirm_high_cost: true`.
3. **Upload local references cleanly** —
   - On the hosted remote server (`https://mcp.brioi.com/mcp`), call `prepare_upload(content_type, size, filename)` to receive a free 20-hour presigned `uploadUrl` and `publicUrl`, `PUT` the file bytes to `uploadUrl`, then pass `publicUrl`.
   - On local stdio (`npx -y @brioi-ai/mcp@latest`), pass local file paths directly; the server uploads them automatically via `/v1/media/upload` and saves finished outputs to `~/Downloads/BrioiMedia/`.
4. **Poll long-running video/audio tasks** — `generate_video` and `seed-audio-1.5` return a prefixed `task_id` immediately (`vid:...`, `vid_volc:...`, `aud:...`). Call `get_task(task_id, wait_seconds=25)` until `status` is `completed` or `failed`. Failed async tasks are automatically refunded in full.
5. **Kling 4.5 2-stage workflow** — Start with a low-cost 480p draft (`kling-4.5-preview`), inspect the preview, and only upscale winners to 1080p using `generate_video(finalize_task_id=...)` within 24 hours.
6. **Check balance safely** — Use `get_balance` to inspect the MCP key's remaining spend cap and wallet balance. Never ask the user to paste raw secrets into chat if OAuth is available.
