---
name: ai
description: Call LLMs through @nia-teams/ai: one ILLMClient over Anthropic Messages, OpenAI Chat Completions, OpenAI Responses and Gemini, plus withFallback, generateImage and createDecisionClient. Use when code imports @nia-teams/ai or connects an official or compatible endpoint (DeepSeek, Qwen, Kimi, GLM).
---

Call `createClient({ protocol, model, apiKey, baseURL, ... })` from `@nia-teams/ai`. The client does not read API key or `baseURL` environment variables.
Supported protocols: `anthropic`, `openai-completions`, `openai-responses`, and `gemini`.
OpenAI-compatible endpoints differ in reasoning parameters; set `supportsThinking: true` and `reasoningFormat` (`'thinking_object' | 'enable_thinking' | 'reasoning_object' | 'openai'`) per provider, or thinking options are not sent. Compatible Anthropic endpoints (such as DeepSeek) may ignore `cache_control` and `defer_loading`.
Import message types from `@nia-teams/ai/protocol` and wire formatters from `@nia-teams/ai/adapters` when you do not want to load the Anthropic or OpenAI SDKs.
Wrap clients or lazy factories with `withFallback(primary, { network, policyViolation, refusal })`. After any stream delta has been emitted, `withFallback` does not retry; it rethrows the original error.
Use `createDecisionClient({ client })` for structured JSON answers and `generateImage` with `protocol: 'openai-images' | 'chat-multimodal'`.
Native tool media lives in `OutboundAgentMessage.resolvedMedia` on tool messages and interleaved tool-result events in requests. Chat Completions supports image/audio/video, Responses supports image/audio/video/PDF (serializing audio as `input_audio.audio_url` with canonical-MIME data URIs for base64 input), and Anthropic supports image/PDF; check model-specific capabilities separately. For Chat Completions audio URLs, `audioUrlFormat` defaults to inferring the format from the path extension; set it to `'omit'` for endpoints that expect only the URL in `input_audio.data`.
On `openai-responses` (`ResponsesClient`), pass `webSearch: true` or a `ResponsesWebSearchConfig` (`allowedDomains`, `userLocation`, `searchContextSize`, `includeSources`) to send native `{ type: 'web_search' }` tools (kept in `tools` when `toolChoice: 'none'`). Server-executed `web_search_call` items are parsed into `LLMChatResponse.serverToolCalls` without entering `toolCalls` or emitting `StreamDelta`, and private-use citation markup (`\uE200...\uE201`) is stripped from text, reasoning, and tool arguments across streaming and non-streaming outputs.

Exact signatures: `node_modules/@nia-teams/ai/dist/**/*.d.ts`. Reference manual & TypeScript examples: `node_modules/@nia-teams/ai/README.md` (run `.ts` snippets with `npx tsx`).
