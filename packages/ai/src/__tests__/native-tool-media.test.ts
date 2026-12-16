import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnthropicClient, GeminiClient, OpenAIClient, ResponsesClient } from '../index.js';
import type { EventMessage, OutboundAgentMessage, ResolvedMediaPart } from '../protocol/index.js';

const uris = {
    image: ['https://media.example/image.png', 'data:image/png;base64,aGVsbG8='],
    audio: ['https://media.example/audio.mp3', 'data:audio/wav;base64,aGVsbG8='],
    video: ['https://media.example/video.mp4', 'data:video/mp4;base64,aGVsbG8='],
    pdf: ['https://media.example/file.pdf', 'data:application/pdf;base64,aGVsbG8='],
};
const timestamp = new Date(0);
const options = { apiKey: 'test', baseURL: 'https://api.example/v1', model: 'test-model' };
const tool = (toolCallId: string, resolvedMedia: ResolvedMediaPart[]): OutboundAgentMessage => ({
    type: 'tool', toolCallId, content: `Result ${toolCallId}`, timestamp, resolvedMedia,
});
function batch(first: ResolvedMediaPart[], second: ResolvedMediaPart[]): OutboundAgentMessage[] {
    return [
        { type: 'assistant', content: null, timestamp, toolCalls: ['a', 'b'].map(id => ({ id, name: 'read', arguments: '{}' })) },
        tool('a', first), tool('b', second),
        { type: 'event', eventType: 'user', content: 'Next', timestamp },
    ];
}
function capture(reply: object) {
    const bodies: Array<{ messages: unknown[]; input: unknown[] }> = [];
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(init!.body as string));
        return Response.json(reply);
    });
    vi.stubGlobal('fetch', fetch);
    return { bodies, fetch };
}
afterEach(() => vi.unstubAllGlobals());

describe('native tool-result wire serialization', () => {
    it.each(['test-model', 'qwen-test'])('batches OpenAI Chat Completions media after all tool results (%s)', async (model) => {
        const { bodies } = capture({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
        const messages = batch([{ type: 'image', url: uris.image[0] }, { type: 'audio', url: uris.audio[0] }, { type: 'video', url: uris.video[0] }],
            [{ type: 'image', url: uris.image[1] }, { type: 'audio', url: uris.audio[1] }, { type: 'video', url: uris.video[1] }]);
        const original = structuredClone(messages);
        await new OpenAIClient({ ...options, model }).chat({ messages });
        expect(messages).toEqual(original);
        expect(bodies[0].messages.slice(1, 4)).toEqual([
            { role: 'tool', tool_call_id: 'a', content: 'Result a' },
            { role: 'tool', tool_call_id: 'b', content: 'Result b' },
            { role: 'user', content: [
                { type: 'image_url', image_url: { url: uris.image[0] } },
                { type: 'input_audio', input_audio: { data: uris.audio[0], format: 'mp3' } },
                { type: 'video_url', video_url: { url: uris.video[0] } },
                { type: 'image_url', image_url: { url: uris.image[1] } },
                { type: 'input_audio', input_audio: { data: 'aGVsbG8=', format: 'wav' } },
                { type: 'video_url', video_url: { url: uris.video[1] } },
            ] },
        ]);
        expect(bodies[0].messages).toHaveLength(5);
    });
    it.each([
        ['audio/mpeg', 'mp3'],
        ['audio/wav', 'wav'],
        ['audio/ogg', 'ogg'],
        ['audio/mp4', 'm4a'],
        ['audio/webm', 'webm'],
        ['audio/flac', 'flac'],
        ['audio/aac', 'aac'],
    ])('serializes Chat Completions %s base64 audio as %s', async (mimeType, format) => {
        const { bodies } = capture({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
        const messages = batch([{ type: 'audio', url: `data:${mimeType};base64,aGVsbG8=` }], []);
        await new OpenAIClient(options).chat({ messages });
        expect(bodies[0].messages[3]).toStrictEqual({ role: 'user', content: [
            { type: 'input_audio', input_audio: { data: 'aGVsbG8=', format } },
        ] });
    });
    it.each(['tool', 'event'] as const)('rejects unsupported base64 audio MIME types on Chat Completions %s messages', async (type) => {
        const { fetch } = capture({});
        const resolvedMedia: ResolvedMediaPart[] = [{ type: 'audio', url: 'data:audio/aiff;base64,aGVsbG8=' }];
        const messages: OutboundAgentMessage[] = type === 'tool' ? batch(resolvedMedia, []) : [
            { type: 'event', eventType: 'user', content: 'Listen', timestamp, resolvedMedia },
        ];
        await expect(new OpenAIClient(options).chat({ messages })).rejects.toThrow('Unsupported audio MIME type');
        expect(fetch).not.toHaveBeenCalled();
    });
    it.each([
        ['https://oss.example.com/a/b/voice.wav', 'wav'],
        ['https://oss.example.com/a/b/voice.mp3', 'mp3'],
        ['https://oss.example.com/a/b/voice.m4a', 'm4a'],
        ['https://oss.example.com/a/b/voice.ogg', 'ogg'],
        ['https://oss.example.com/a/b/voice.flac', 'flac'],
        ['https://oss.example.com/a/b/voice.aac', 'aac'],
        ['https://oss.example.com/a/b/voice.webm', 'webm'],
        ['https://oss.example.com/a/b/voice.WAV#voice.mp3', 'wav'],
        ['https://oss.example.com/a/b/voice.wav?OSSAccessKeyId=x&Signature=y', 'wav'],
    ])('infers the Chat Completions audio format from %s', async (url, format) => {
        const { bodies } = capture({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
        await new OpenAIClient(options).chat({ messages: batch([{ type: 'audio', url }], []) });
        expect(bodies[0].messages[3]).toStrictEqual({ role: 'user', content: [
            { type: 'input_audio', input_audio: { data: url, format } },
        ] });
    });
    it.each([
        'https://oss.example.com/a/b/voice',
        'https://oss.example.com/a/b/voice.aiff',
        'https://oss.example.com/a.wav/voice?filename=voice.mp3',
    ])('rejects Chat Completions audio URLs with no supported path extension (%s)', async (url) => {
        const { fetch } = capture({});
        await expect(new OpenAIClient(options).chat({ messages: batch([{ type: 'audio', url }], []) }))
            .rejects.toThrow('Audio URL path has a missing or unsupported file extension');
        expect(fetch).not.toHaveBeenCalled();
    });
    it.each([
        'https://oss.example.com/a/b/voice',
        'https://oss.example.com/a/b/voice.wav',
    ])('omits format for Chat Completions URL audio only (%s)', async (url) => {
        const { bodies } = capture({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
        const messages: OutboundAgentMessage[] = [{ type: 'event', eventType: 'user', content: 'Listen', timestamp, resolvedMedia: [
            { type: 'audio', url },
            { type: 'audio', url: 'data:audio/flac;base64,aGVsbG8=' },
        ] }];
        await new OpenAIClient({ ...options, audioUrlFormat: 'omit' }).chat({ messages });
        expect(bodies[0].messages).toStrictEqual([{ role: 'user', content: [
            { type: 'text', text: 'Listen' },
            { type: 'input_audio', input_audio: { data: url } },
            { type: 'input_audio', input_audio: { data: 'aGVsbG8=', format: 'flac' } },
        ] }]);
    });
    it.each(uris.pdf)('rejects PDF before sending OpenAI Chat Completions requests (%s)', async (url) => {
        const { fetch } = capture({});
        await expect(new OpenAIClient(options).chat({ messages: batch([{ type: 'pdf', url }], []) }))
            .rejects.toThrow('OpenAI Chat Completions does not support pdf media in tool results');
        expect(fetch).not.toHaveBeenCalled();
    });
    it('inlines Responses image, audio, and PDF, and queues paired video messages after the batch', async () => {
        const { bodies } = capture({ id: 'response', status: 'completed', output: [] });
        const modalities = ['image', 'audio', 'video', 'pdf'] as const;
        const parts = (index: number) => modalities.map(type => ({ type, url: uris[type][index] }));
        await new ResponsesClient(options).chat({ messages: batch(parts(0), parts(1)) });
        expect(bodies[0].input.slice(2)).toEqual([
            { type: 'function_call_output', call_id: 'a', output: [
                { type: 'input_text', text: 'Result a' },
                { type: 'input_image', image_url: uris.image[0] },
                { type: 'input_audio', audio_url: uris.audio[0] },
                { type: 'input_file', file_url: uris.pdf[0] },
            ] },
            { type: 'function_call_output', call_id: 'b', output: [
                { type: 'input_text', text: 'Result b' },
                { type: 'input_image', image_url: uris.image[1] },
                { type: 'input_audio', audio_url: uris.audio[1] },
                { type: 'input_file', filename: 'document.pdf', file_data: uris.pdf[1] },
            ] },
            { type: 'message', role: 'user', content: [{ type: 'input_video', video_url: uris.video[0] }] },
            { type: 'message', role: 'user', content: [{ type: 'input_video', video_url: uris.video[1] }] },
            { type: 'message', role: 'user', content: 'Next' },
        ]);
    });
    it.each([
        ['audio/ogg', 'audio/ogg'],
        ['audio/mp4', 'audio/mp4'],
        ['audio/x-m4a', 'audio/mp4'],
        ['audio/m4a', 'audio/mp4'],
        ['audio/webm', 'audio/webm'],
        ['audio/webm;codecs=opus', 'audio/webm'],
        ['audio/mpeg', 'audio/mpeg'],
        ['audio/mp3', 'audio/mpeg'],
        ['audio/wav', 'audio/wav'],
        ['audio/x-wav', 'audio/wav'],
        ['audio/flac', 'audio/flac'],
        ['audio/aac', 'audio/aac'],
    ])('serializes Responses %s base64 audio as audio_url with %s in tool outputs and user input', async (mimeType, canonicalMime) => {
        const { bodies } = capture({ id: 'response', status: 'completed', output: [] });
        const audio: ResolvedMediaPart = { type: 'audio', url: `data:${mimeType};base64,aGVsbG8=` };
        const messages = batch([audio], []);
        messages[3] = { type: 'event', eventType: 'user', content: 'Listen', timestamp, resolvedMedia: [audio] };
        await new ResponsesClient(options).chat({ messages });
        const expectedAudio = { type: 'input_audio', audio_url: `data:${canonicalMime};base64,aGVsbG8=` };
        expect(bodies[0].input.slice(2)).toEqual([
            { type: 'function_call_output', call_id: 'a', output: [{ type: 'input_text', text: 'Result a' }, expectedAudio] },
            { type: 'function_call_output', call_id: 'b', output: 'Result b' },
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Listen' }, expectedAudio] },
        ]);
    });
    it('rejects unsupported base64 audio MIME types before sending Responses requests', async () => {
        const { fetch } = capture({});
        const messages = batch([{ type: 'audio', url: 'data:audio/aiff;base64,aGVsbG8=' }], []);
        await expect(new ResponsesClient(options).chat({ messages })).rejects.toThrow('Unsupported audio MIME type');
        expect(fetch).not.toHaveBeenCalled();
    });
    it('preserves a string Responses output for video-only results', async () => {
        const { bodies } = capture({ id: 'response', status: 'completed', output: [] });
        await new ResponsesClient(options).chat({ messages: batch([{ type: 'video', url: uris.video[0] }], []) });
        expect(bodies[0].input.slice(2, 5)).toEqual([
            { type: 'function_call_output', call_id: 'a', output: 'Result a' },
            { type: 'function_call_output', call_id: 'b', output: 'Result b' },
            { type: 'message', role: 'user', content: [{ type: 'input_video', video_url: uris.video[0] }] },
        ]);
    });
    it('serializes Responses reference video parts as input_video_reference via pendingVideos and inline events when videoRead is configured', async () => {
        const { bodies } = capture({ id: 'response', status: 'completed', output: [] });
        const refA: ResolvedMediaPart = { type: 'video', mediaId: 'vid_a', mimeType: 'video/mp4', url: '' };
        const refB: ResolvedMediaPart = { type: 'video', mediaId: 'vid_b', mimeType: 'video/mp4', url: '' };
        const messages = batch([refA], [{ type: 'image', url: uris.image[0] }, refB]);
        messages[3] = { type: 'event', eventType: 'user', content: 'Watch', timestamp, resolvedMedia: [refA] };
        const videoRead = {
            getMetadata: async () => ({ duration_seconds: 10, width: 1280, height: 720, source_fps: 30, has_audio: true }),
            readVideo: async () => ({}),
        };
        await new ResponsesClient({ ...options, videoRead }).chat({ messages });
        expect(bodies[0].input.slice(2)).toEqual([
            { type: 'function_call_output', call_id: 'a', output: 'Result a' },
            { type: 'function_call_output', call_id: 'b', output: [
                { type: 'input_text', text: 'Result b' },
                { type: 'input_image', image_url: uris.image[0] },
            ] },
            { type: 'message', role: 'user', content: [{ type: 'input_video_reference', execution: 'client', video_id: 'vid_a' }] },
            { type: 'message', role: 'user', content: [{ type: 'input_video_reference', execution: 'client', video_id: 'vid_b' }] },
            { type: 'message', role: 'user', content: [
                { type: 'input_text', text: 'Watch' },
                { type: 'input_video_reference', execution: 'client', video_id: 'vid_a' },
            ] },
        ]);
    });
    it('throws for reference-only video when videoRead is not configured and falls back to input_video when url is present', async () => {
        const { fetch } = capture({});
        const refOnly: ResolvedMediaPart = { type: 'video', mediaId: 'vid_a', mimeType: 'video/mp4', url: '' };
        await expect(new ResponsesClient(options).chat({ messages: batch([refOnly], []) }))
            .rejects.toThrow('ResponsesClient requires videoRead handler for reference video media');
        expect(fetch).not.toHaveBeenCalled();

        const { bodies } = capture({ id: 'response', status: 'completed', output: [] });
        const refWithUrl: ResolvedMediaPart = { type: 'video', mediaId: 'vid_a', mimeType: 'video/mp4', url: uris.video[0] };
        await new ResponsesClient(options).chat({ messages: batch([refWithUrl], []) });
        expect(bodies[0].input.slice(2, 5)).toEqual([
            { type: 'function_call_output', call_id: 'a', output: 'Result a' },
            { type: 'function_call_output', call_id: 'b', output: 'Result b' },
            { type: 'message', role: 'user', content: [{ type: 'input_video', video_url: uris.video[0] }] },
        ]);
    });
    it('places a single Anthropic tool PDF beside its tool result without changing the text content', async () => {
        const { bodies } = capture({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: {} });
        const messages: OutboundAgentMessage[] = [
            { type: 'assistant', content: null, timestamp, toolCalls: [{ id: 'a', name: 'read', arguments: '{}' }] },
            tool('a', [{ type: 'pdf', url: uris.pdf[1] }]),
        ];
        await new AnthropicClient(options).chat({ messages });
        expect(bodies[0].messages.slice(1)).toEqual([{ role: 'user', content: [
            { type: 'tool_result', tool_use_id: 'a', content: 'Result a' },
            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'aGVsbG8=' } },
        ] }]);
    });
    it.each([false, true])('places Anthropic PDFs after all parallel tool results and keeps images nested (interleaved event: %s)', async (withEvent) => {
        const { bodies } = capture({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: {} });
        const parts = (i: number): ResolvedMediaPart[] => [{ type: 'image', url: uris.image[i] }, { type: 'pdf', url: uris.pdf[i] }];
        const messages = batch(parts(0), parts(1));
        if (withEvent) {
            messages.splice(2, 0, {
                type: 'event', eventType: 'tool.result', content: 'Interleaved', timestamp,
                resolvedMedia: [{ type: 'pdf', url: 'https://media.example/event.pdf' }],
            });
        }
        await new AnthropicClient(options).chat({ messages });
        expect(bodies[0].messages.slice(1)).toEqual([{ role: 'user', content: [
            { type: 'tool_result', tool_use_id: 'a', content: [
                { type: 'text', text: 'Result a' },
                { type: 'image', source: { type: 'url', url: uris.image[0] } },
            ] },
            { type: 'tool_result', tool_use_id: 'b', content: [
                { type: 'text', text: 'Result b' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
            ] },
            { type: 'document', source: { type: 'url', url: uris.pdf[0] } },
            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'aGVsbG8=' } },
            ...(withEvent ? [
                { type: 'text', text: 'Interleaved' },
                { type: 'document', source: { type: 'url', url: 'https://media.example/event.pdf' } },
            ] : []),
            { type: 'text', text: 'Next' },
        ] }]);
    });
    it.each((['audio', 'video'] as const).flatMap(type => uris[type].map(url => ({ type, url }))))('rejects unsupported Anthropic $type ($url)', async (part) => {
        const { fetch } = capture({});
        await expect(new AnthropicClient(options).chat({ messages: batch([], [part]) }))
            .rejects.toThrow(`Anthropic does not support ${part.type} media in tool results`);
        expect(fetch).not.toHaveBeenCalled();
    });
    it('serializes native Gemini tool media as inlineData/fileData after parallel function responses', async () => {
        const { bodies } = capture({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
        const messages = batch(
            [{ type: 'image', url: uris.image[0], mimeType: 'image/png' }, { type: 'audio', url: uris.audio[1] }],
            [{ type: 'pdf', url: uris.pdf[1] }, { type: 'video', url: uris.video[0] }],
        );
        await new GeminiClient(options).chat({ messages });
        const contents = (bodies[0] as unknown as { contents: Array<{ role: string; parts: unknown[] }> }).contents;
        expect(contents[1]).toEqual({
            role: 'user',
            parts: [
                { functionResponse: { id: 'a', name: 'read', response: { content: 'Result a' } } },
                { functionResponse: { id: 'b', name: 'read', response: { content: 'Result b' } } },
                { fileData: { fileUri: uris.image[0], mimeType: 'image/png' } },
                { inlineData: { mimeType: 'audio/wav', data: 'aGVsbG8=' } },
                { inlineData: { mimeType: 'application/pdf', data: 'aGVsbG8=' } },
                { fileData: { fileUri: uris.video[0], mimeType: 'video/mp4' } },
                { text: 'Next' },
            ],
        });
    });
    it.each([
        'data:application/pdf,invalid',
        'data:application/pdf;base64,',
        'data:application/pdf;base64,aGVsbG8',
    ])('rejects a malformed Responses data URI (%s)', async (url) => {
        const { fetch } = capture({});
        await expect(new ResponsesClient(options).chat({ messages: batch([{ type: 'pdf', url }], []) }))
            .rejects.toThrow('Resolved media requires an HTTPS URL or a base64 data URI');
        expect(fetch).not.toHaveBeenCalled();
    });
});


describe('interleaved tool-result wire serialization', () => {
    const resultText = '[Tool Result] toolCallId=a isError=false\nRead result';
    const event = (resolvedMedia: ResolvedMediaPart[], extra?: Partial<EventMessage>): OutboundAgentMessage => ({
        type: 'event', eventType: 'tool.result', content: resultText, timestamp, ...extra, resolvedMedia,
    });
    const interleaved = (resolvedMedia: ResolvedMediaPart[], extra?: Partial<EventMessage>) => [
        ...batch([], []), event(resolvedMedia, extra),
    ];
    const parts = (...modalities: ResolvedMediaPart['type'][]): ResolvedMediaPart[] =>
        modalities.flatMap(type => uris[type].map(url => ({ type, url })));

    it('adds media to OpenAI Chat Completions event content alongside legacy attachments and context', async () => {
        const { bodies } = capture({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
        const messages = interleaved(parts('image', 'audio', 'video'), {
            attachments: [{ type: 'image', mediaType: 'image/gif', data: 'YQ==' }], context: ['Context'],
        });
        const snapshot = structuredClone(messages);
        await new OpenAIClient(options).chat({ messages });
        expect(messages).toEqual(snapshot);
        expect(bodies[0].messages.slice(1)).toEqual([
            { role: 'tool', tool_call_id: 'a', content: 'Result a' },
            { role: 'tool', tool_call_id: 'b', content: 'Result b' },
            { role: 'user', content: 'Next' },
            { role: 'user', content: [
                { type: 'image_url', image_url: { url: 'data:image/gif;base64,YQ==' } },
                { type: 'text', text: `${resultText}\n\nContext` },
                ...uris.image.map(url => ({ type: 'image_url', image_url: { url } })),
                { type: 'input_audio', input_audio: { data: uris.audio[0], format: 'mp3' } },
                { type: 'input_audio', input_audio: { data: 'aGVsbG8=', format: 'wav' } },
                ...uris.video.map(url => ({ type: 'video_url', video_url: { url } })),
            ] },
        ]);
    });

    it('keeps Responses image, audio, video, and PDF inside the interleaved user item', async () => {
        const { bodies } = capture({ id: 'response', status: 'completed', output: [] });
        await new ResponsesClient(options).chat({ messages: interleaved(parts('image', 'audio', 'video', 'pdf')) });
        expect(bodies[0].input.slice(2)).toEqual([
            { type: 'function_call_output', call_id: 'a', output: 'Result a' },
            { type: 'function_call_output', call_id: 'b', output: 'Result b' },
            { type: 'message', role: 'user', content: 'Next' },
            { type: 'message', role: 'user', content: [
                { type: 'input_text', text: resultText },
                ...uris.image.map(url => ({ type: 'input_image', image_url: url })),
                { type: 'input_audio', audio_url: uris.audio[0] },
                { type: 'input_audio', audio_url: uris.audio[1] },
                ...uris.video.map(url => ({ type: 'input_video', video_url: url })),
                { type: 'input_file', file_url: uris.pdf[0] },
                { type: 'input_file', filename: 'document.pdf', file_data: uris.pdf[1] },
            ] },
        ]);
    });

    it('adds Anthropic image and document blocks after the interleaved event text in the merged user message', async () => {
        const { bodies } = capture({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: {} });
        await new AnthropicClient(options).chat({ messages: interleaved(parts('image', 'pdf')) });
        expect(bodies[0].messages[1]).toEqual({ role: 'user', content: [
            { type: 'tool_result', tool_use_id: 'a', content: 'Result a' },
            { type: 'tool_result', tool_use_id: 'b', content: 'Result b' },
            { type: 'text', text: 'Next' },
            { type: 'text', text: resultText },
            { type: 'image', source: { type: 'url', url: uris.image[0] } },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
            { type: 'document', source: { type: 'url', url: uris.pdf[0] } },
            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'aGVsbG8=' } },
        ] });
    });

    it('adds Gemini inlineData and fileData parts after interleaved event text alongside legacy attachments', async () => {
        const { bodies } = capture({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
        await new GeminiClient(options).chat({
            messages: interleaved(parts('image', 'audio', 'pdf'), {
                attachments: [{ type: 'image', mediaType: 'image/gif', data: 'YQ==' }],
            }),
        });
        const contents = (bodies[0] as unknown as { contents: Array<{ role: string; parts: unknown[] }> }).contents;
        expect(contents[1]).toEqual({
            role: 'user',
            parts: [
                { functionResponse: { id: 'a', name: 'read', response: { content: 'Result a' } } },
                { functionResponse: { id: 'b', name: 'read', response: { content: 'Result b' } } },
                { text: 'Next' },
                { inlineData: { mimeType: 'image/gif', data: 'YQ==' } },
                { text: resultText },
                { fileData: { fileUri: uris.image[0], mimeType: 'image/png' } },
                { inlineData: { mimeType: 'image/png', data: 'aGVsbG8=' } },
                { fileData: { fileUri: uris.audio[0], mimeType: 'audio/mpeg' } },
                { inlineData: { mimeType: 'audio/wav', data: 'aGVsbG8=' } },
                { fileData: { fileUri: uris.pdf[0], mimeType: 'application/pdf' } },
                { inlineData: { mimeType: 'application/pdf', data: 'aGVsbG8=' } },
            ],
        });
    });

    it.each([
        { Client: OpenAIClient, protocol: 'OpenAI Chat Completions', type: 'pdf' },
        { Client: AnthropicClient, protocol: 'Anthropic', type: 'audio' },
        { Client: AnthropicClient, protocol: 'Anthropic', type: 'video' },
    ] as const)('$protocol rejects unsupported event $type media before sending', async ({ Client, protocol, type }) => {
        const { fetch } = capture({});
        await expect(new Client(options).chat({ messages: interleaved(parts(type)) }))
            .rejects.toThrow(`${protocol} does not support ${type} media in tool results`);
        expect(fetch).not.toHaveBeenCalled();
    });
});
