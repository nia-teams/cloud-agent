import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResponsesClient } from '@nia-teams/ai';
import { AgentRuntime, InMemoryMediaStore, RESPONSES_VIDEO_METADATA_TOOL_NAME, RESPONSES_VIDEO_READ_TOOL_NAME } from '../index.js';
import type { AgentRuntimeConfig, MediaInputConfig, MediaRef, RequestMediaLimits, StoreMediaInput, Tool, ToolMessage } from '../index.js';
import { resolveRequestMedia, storeToolMedia } from '../media.js';
import { MemoryStore, MockLLMClient, userEvent } from './fixtures.js';

const MiB = 1024 * 1024;
const videoUrl = 'https://media.example/video.mp4';
const imageUrl = 'https://media.example/image.png';
const image = { type: 'image', mimeType: 'image/png' } as const;
const video = { type: 'video', mimeType: 'video/mp4' } as const;
const toolCall = (id: string) => ({ id, name: 'read', arguments: '{}' });
const read = (execute: Tool['execute']): Tool => ({ name: 'read', description: 'Read media', inputSchema: {}, execute });
const storeMedia = (...inputs: StoreMediaInput[]) => read(async (_input, ctx) => {
    const media: MediaRef[] = [];
    for (const input of inputs)
        media.push(await ctx.storeMedia!(input));
    return { content: 'Read result', media };
});
async function runRead(tool: Tool, config: Partial<AgentRuntimeConfig> = {}) {
    const store = new MemoryStore([userEvent('read')]);
    const client = new MockLLMClient([{ toolCalls: [toolCall('read')] }, { content: 'done' }]);
    const runtime = new AgentRuntime({ store, sessionId: 'session', ...config });
    await runtime.run({ client, systemPrompt: '', tools: [tool] });
    const persisted = store.stored.find(message => message.type === 'tool')!;
    const outbound = client.calls[1].messages.find(message => message.type === 'tool')!;
    return { store, runtime, persisted, outbound };
}

describe('native tool media', () => {
    it.each([false, true])('exposes ctx.storeMedia only when a store is configured (%s)', async enabled => {
        const execute = vi.fn<Tool['execute']>(async () => 'done');
        await runRead(read(execute), enabled ? { mediaStore: new InMemoryMediaStore() } : {});
        expect(typeof execute.mock.calls[0][1].storeMedia).toBe(enabled ? 'function' : 'undefined');
    });
    it.each<{ label: string; input: StoreMediaInput; mediaInput?: MediaInputConfig; error: string; put?: boolean }>([
        { label: 'missing source', input: image, error: 'requires bytes or a public URL' },
        { label: 'insecure public URL', input: { ...video, publicUrl: 'http://media.example/video.mp4' }, mediaInput: { video: 'url' }, error: 'requires an HTTPS public URL' },
        { label: 'invalid size', input: { ...image, bytes: Buffer.from('image'), sizeBytes: -1 }, mediaInput: { image: 'base64' }, error: 'size must be a non-negative integer' },
        { label: 'unsupported modality', input: { ...video, publicUrl: videoUrl }, mediaInput: { image: 'url' }, error: 'does not support video media' },
        { label: 'omitted mediaInput', input: { ...image, bytes: Buffer.from('image') }, error: 'does not support image media' },
        { label: 'missing bytes', input: { ...image, publicUrl: imageUrl }, mediaInput: { image: 'base64' }, error: 'requires bytes for image media' },
        { label: 'oversized base64 input', input: { ...image, bytes: Buffer.alloc(1), sizeBytes: 20 * MiB + 1 }, mediaInput: { image: 'base64' }, error: 'exceeded the 20 MiB request media budget' },
        { label: 'oversized bytes with underreported size', input: { ...image, bytes: Buffer.alloc(20 * MiB + 1), sizeBytes: 1 }, mediaInput: { image: 'base64' }, error: 'exceeded the 20 MiB request media budget' },
        { label: 'missing public URL', input: { ...video, bytes: Buffer.from('video') }, mediaInput: { video: 'url' }, error: 'could not provide a public URL for video media', put: true },
    ])('returns a tool error for $label', async ({ input, mediaInput, error, put = false }) => {
        const mediaStore = new InMemoryMediaStore();
        const putSpy = vi.spyOn(mediaStore, 'put');
        const { outbound, persisted } = await runRead(storeMedia(input), { mediaStore, mediaInput });
        expect(persisted.content).toContain(error);
        expect(persisted.isError).toBe(true);
        expect(persisted.media).toBeUndefined();
        expect(outbound).toEqual(persisted);
        expect(putSpy).toHaveBeenCalledTimes(put ? 1 : 0);
    });
    it('reports store write failures as tool errors without exposing store details', async () => {
        const mediaStore = new InMemoryMediaStore();
        vi.spyOn(mediaStore, 'put').mockRejectedValueOnce(new Error('private store details'));
        const { persisted } = await runRead(storeMedia({ ...image, bytes: Buffer.from('hello') }), { mediaStore, mediaInput: { image: 'base64' } });
        expect(persisted).toMatchObject({ isError: true, content: 'The media store could not save the media.' });
    });
    it('reports URL lookup failures without exposing store details', async () => {
        const mediaStore = new InMemoryMediaStore();
        vi.spyOn(mediaStore, 'getPublicUrl').mockRejectedValueOnce(new Error('private store details'));
        const { outbound } = await runRead(storeMedia({ ...video, publicUrl: videoUrl }), { mediaStore, mediaInput: { video: 'url' } });
        expect(outbound).toMatchObject({ isError: true, content: 'The media store could not provide a public URL for video media.' });
    });
    it('lets tools catch validation errors and continue with a text result', async () => {
        const catchError = vi.fn();
        const { persisted } = await runRead(read(async (_input, ctx) => {
            try {
                await ctx.storeMedia!(image);
            }
            catch (error) {
                catchError(error);
            }
            return 'Text result';
        }), { mediaStore: new InMemoryMediaStore() });
        expect(catchError).toHaveBeenCalledExactlyOnceWith(new Error('Media requires bytes or a public URL.'));
        expect(persisted).toMatchObject({ isError: false, content: 'Text result' });
    });
    it('stores only pointers and resolves a mixed base64 image and >20 MiB URL-only video in original order', async () => {
        const mediaStore = new InMemoryMediaStore();
        const put = vi.spyOn(mediaStore, 'put');
        const getBase64 = vi.spyOn(mediaStore, 'getBase64');
        const getUrl = vi.spyOn(mediaStore, 'getPublicUrl');
        const { persisted, outbound } = await runRead(storeMedia({ ...video, publicUrl: videoUrl, sizeBytes: 30 * MiB },
            { ...image, bytes: Buffer.from('hello') }), { mediaStore, mediaInput: { image: 'base64', video: 'url' } });
        const [videoRef, imageRef] = persisted.media!;
        expect(persisted.media).toEqual([
            { ...video, mediaId: expect.any(String), sizeBytes: 30 * MiB },
            { ...image, mediaId: expect.any(String), sizeBytes: 5 },
        ]);
        expect(persisted).not.toHaveProperty('resolvedMedia');
        expect(JSON.stringify(persisted)).not.toMatch(/https:|base64|aGVsbG8=/);
        expect(put.mock.calls).toEqual([
            [{ bytes: undefined, publicUrl: videoUrl, mimeType: video.mimeType, sizeBytes: 30 * MiB, sessionId: 'session' }],
            [{ bytes: Buffer.from('hello'), publicUrl: undefined, mimeType: image.mimeType, sizeBytes: 5, sessionId: 'session' }],
        ]);
        expect(getBase64.mock.calls).toEqual([[imageRef.mediaId]]);
        expect(getUrl.mock.calls).toEqual([[videoRef.mediaId], [videoRef.mediaId]]);
        expect(outbound).not.toHaveProperty('media');
        expect(outbound.resolvedMedia).toEqual([
            { ...video, url: videoUrl }, { ...image, url: 'data:image/png;base64,aGVsbG8=' },
        ]);
    });
    it('persists media on interleaved results and resolves it in this turn and after reload', async () => {
        const mediaStore = new InMemoryMediaStore();
        const sessionId = 'session';
        const sizeBytes = 5;
        const oldMediaId = await mediaStore.put({ ...image, bytes: Buffer.from('older'), sizeBytes, sessionId });
        const timestamp = new Date(0);
        const store = new MemoryStore([
            { type: 'assistant', content: null, toolCalls: [toolCall('old')], timestamp },
            { type: 'tool', toolCallId: 'old', content: 'Old result', media: [{ ...image, mediaId: oldMediaId, sizeBytes }], timestamp },
            userEvent('read'),
        ]);
        const input = userEvent('steer while reading');
        const newMediaTool = storeMedia({ ...image, bytes: Buffer.from('hello') }, { ...image, bytes: Buffer.from('other') });
        const tool = read(async (args, ctx) => {
            const result = await newMediaTool.execute(args, ctx);
            store.enqueue(input);
            return result;
        });
        let mediaInput: MediaInputConfig = { image: 'base64' };
        const config: AgentRuntimeConfig = { store, sessionId, mediaStore, mediaInput: () => mediaInput };
        const client = new MockLLMClient([{ toolCalls: [toolCall('read')] }, { content: 'done' }]);
        await new AgentRuntime(config).run({ client, systemPrompt: '', tools: [tool] });

        const placeholder = store.stored.find(msg => msg.type === 'tool' && msg.toolCallId === 'read');
        expect(placeholder?.content).toBe('[Tool running...]');
        expect(placeholder).not.toHaveProperty('media');
        const persisted = store.stored.find(msg => msg.type === 'event' && msg.eventType === 'tool.result');
        expect(store.stored.indexOf(placeholder!)).toBeLessThan(store.stored.indexOf(input));
        expect(store.stored.indexOf(persisted!)).toBeGreaterThan(store.stored.indexOf(input));
        const resultText = '[Tool Result] toolCallId=read isError=false\nRead result';
        expect(persisted).toMatchObject({ content: resultText, media: [
            { ...image, mediaId: expect.any(String), sizeBytes },
            { ...image, mediaId: expect.any(String), sizeBytes },
        ] });
        expect(persisted).not.toHaveProperty('resolvedMedia');
        const persistedSnapshot = structuredClone(persisted);
        const outbound = client.calls[1].messages.find(msg => msg.type === 'event' && msg.eventType === 'tool.result');
        expect(outbound?.content).toContain(resultText);
        expect(outbound).not.toHaveProperty('media');
        expect(outbound).toHaveProperty('resolvedMedia', [
            { ...image, url: 'data:image/png;base64,aGVsbG8=' },
            { ...image, url: 'data:image/png;base64,b3RoZXI=' },
        ]);
        const oldOutbound = client.calls[1].messages.find(msg => msg.type === 'tool' && msg.toolCallId === 'old');
        expect(oldOutbound).toHaveProperty('resolvedMedia', [{ ...image, url: 'data:image/png;base64,b2xkZXI=' }]);

        // Reload only the interleaved turn to exercise the request path with event references alone.
        const reloaded = new MemoryStore(structuredClone(store.stored.slice(2)));
        const nextRequest = async () => {
            const nextClient = new MockLLMClient([{ content: 'done' }]);
            reloaded.enqueue(userEvent('continue'));
            await new AgentRuntime({ ...config, store: reloaded }).run({ client: nextClient, systemPrompt: '', tools: [] });
            return nextClient.calls[0].messages.find(msg => msg.type === 'event' && msg.eventType === 'tool.result');
        };
        expect(await nextRequest()).toEqual(outbound);
        await mediaStore.delete(sessionId);
        expect((await nextRequest())?.content).toContain('image base64 is missing or expired');
        mediaInput = {};
        expect((await nextRequest())?.content).toContain('the current model does not support image media');
        expect(persisted).toEqual(persistedSnapshot);
    });
    it('allows a URL store to upload supplied bytes lazily', async () => {
        const mediaStore = new InMemoryMediaStore();
        const put = vi.spyOn(mediaStore, 'put');
        const getBase64 = vi.spyOn(mediaStore, 'getBase64');
        const uploads = vi.fn((_bytes: Buffer) => videoUrl);
        const urls = new Map<string, string>();
        const getUrl = vi.spyOn(mediaStore, 'getPublicUrl').mockImplementation(async id => {
            const bytes = put.mock.calls[0]?.[0].bytes;
            if (!urls.has(id) && bytes)
                urls.set(id, uploads(bytes));
            return urls.get(id) ?? null;
        });
        const { outbound } = await runRead(storeMedia({ ...video, bytes: Buffer.from('video') }), { mediaStore, mediaInput: { video: 'url' } });
        expect(outbound.resolvedMedia).toEqual([{ ...video, url: videoUrl }]);
        expect(getUrl).toHaveBeenCalledTimes(2); // Tool-time validation and outbound resolution.
        expect(uploads).toHaveBeenCalledExactlyOnceWith(Buffer.from('video'));
        expect(getBase64).not.toHaveBeenCalled();
    });
    it('uses newest-first budget, checks actual bytes, and does not charge URLs', async () => {
        const mediaStore = new InMemoryMediaStore();
        const base64 = Buffer.alloc(11 * MiB).toString('base64');
        const getBase64 = vi.spyOn(mediaStore, 'getBase64').mockResolvedValue(base64);
        const getUrl = vi.spyOn(mediaStore, 'getPublicUrl').mockResolvedValue(videoUrl);
        const pastTool = (id: string, mediaId: string, sizeBytes: number): ToolMessage => ({
            type: 'tool', toolCallId: id, content: id, timestamp: new Date(), media: [{ ...image, sizeBytes, mediaId }],
        });
        const old = pastTool('old', 'old-image', 11 * MiB);
        const middle = pastTool('middle', 'middle-image', 1);
        const newest = pastTool('new', 'new-image', 11 * MiB);
        newest.media!.unshift({ ...video, mediaId: 'video', sizeBytes: 50 * MiB });
        const history = [old, middle, newest].flatMap(tool => ([
            { type: 'assistant' as const, timestamp: new Date(), content: null, toolCalls: [toolCall(tool.toolCallId)] }, tool,
        ]));
        const store = new MemoryStore([...history, userEvent('continue')]);
        const client = new MockLLMClient([{ content: 'done' }]);
        const before = structuredClone(history);
        await new AgentRuntime({ store, sessionId: 'session', mediaStore, mediaInput: { image: 'base64', video: 'url' } })
            .run({ client, systemPrompt: '', tools: [] });
        const [oldestOut, middleOut, newestOut] = client.calls[0].messages.filter(message => message.type === 'tool');
        expect(getUrl.mock.calls).toEqual([['video']]);
        expect(getBase64.mock.calls).toEqual([['new-image'], ['middle-image']]);
        for (const dropped of [oldestOut, middleOut]) {
            expect(dropped.resolvedMedia).toBeUndefined();
            expect(dropped.content).toContain('[Media unavailable: exceeded 20 MiB request media budget. Call read again or continue based on text.]');
        }
        expect(newestOut.resolvedMedia?.map(part => part.type)).toEqual(['video', 'image']);
        expect(newestOut.resolvedMedia?.[1].url.length).toBe('data:image/png;base64,'.length + base64.length);
        expect(store.stored.slice(0, history.length)).toEqual(before);
    });
    it.each([null, ''])('degrades to text when getBase64 returns %j', async base64 => {
        const mediaStore = new InMemoryMediaStore();
        vi.spyOn(mediaStore, 'getBase64').mockResolvedValue(base64);
        const { outbound, persisted } = await runRead(storeMedia({ ...image, bytes: Buffer.from('image') }),
            { mediaStore, mediaInput: { image: 'base64' } });
        expect(outbound.content).toContain('image base64 is missing or expired');
        expect(outbound.resolvedMedia).toBeUndefined();
        expect(persisted.content).toBe('Read result');
        expect(persisted.media).toHaveLength(1);
    });
    it.each([
        { label: 'exactly 20 MiB', size: 20 * MiB, fits: true },
        { label: 'one over-budget byte with the same encoded length', size: 20 * MiB + 1, fits: false },
        { label: 'an over-budget encoded length', size: 20 * MiB + 2, fits: false },
    ])('checks the returned Base64 size: $label', async ({ size, fits }) => {
        const mediaStore = new InMemoryMediaStore();
        const base64 = Buffer.alloc(size).toString('base64');
        vi.spyOn(mediaStore, 'getBase64').mockResolvedValue(base64);
        const { outbound } = await runRead(storeMedia({ ...image, bytes: Buffer.from('image') }),
            { mediaStore, mediaInput: { image: 'base64' } });
        if (fits) {
            expect(outbound.resolvedMedia).toHaveLength(1);
            expect(outbound.resolvedMedia?.[0].url === `data:image/png;base64,${base64}`).toBe(true);
        }
        else {
            expect(outbound.content).toContain('exceeded 20 MiB request media budget');
            expect(outbound.resolvedMedia).toBeUndefined();
        }
    });
    it('resolves against each model without mutating stored media or caching expired URLs', async () => {
        let model: MediaInputConfig | undefined = { image: 'url', video: 'url' };
        const mediaStore = new InMemoryMediaStore();
        const getUrl = vi.spyOn(mediaStore, 'getPublicUrl');
        const { store, runtime, persisted, outbound } = await runRead(storeMedia({ ...image, publicUrl: imageUrl }, { ...video, publicUrl: videoUrl }),
            { mediaStore, mediaInput: () => model });
        expect(outbound.resolvedMedia?.length).toBe(2);
        const snapshot = structuredClone(persisted);
        const next = async () => {
            const client = new MockLLMClient([{ content: 'done' }]);
            store.enqueue(userEvent('next'));
            await runtime.run({ client, systemPrompt: '', tools: [] });
            return client.calls[0].messages.find(message => message.type === 'tool')!;
        };
        model = { image: 'base64' };
        const switched = await next();
        expect(switched.content).toContain('image base64 is missing or expired');
        expect(switched.content).toContain('the current model does not support video media');
        expect(switched.resolvedMedia).toBeUndefined();
        model = { image: 'url', video: 'url' };
        await mediaStore.delete('session');
        getUrl.mockRejectedValueOnce(new Error('private details'));
        const expired = await next();
        expect(expired.content).toContain('the media store could not resolve image media');
        expect(expired.content).toContain('video public URL is missing or expired');
        expect(expired.content).not.toContain('private details');
        expect(expired.resolvedMedia).toBeUndefined();
        model = undefined;
        expect((await next()).content).toContain('the current model does not support image media');
        expect(persisted).toEqual(snapshot);
    });
    it('degrades media pointers when no media store is configured', async () => {
        const { outbound, persisted } = await runRead(read(async () => ({ content: 'text', media: [{ ...image, mediaId: 'id', sizeBytes: 1 }] })), { mediaInput: { image: 'url' } });
        expect(outbound.content).toContain('no media store is configured');
        expect(outbound).not.toHaveProperty('media');
        expect(persisted.content).toBe('text');
    });
    it('encodes in-memory bytes once per put and deletes only the requested session', async () => {
        const mediaStore = new InMemoryMediaStore();
        const bytes = Buffer.from('hello');
        const encode = vi.spyOn(bytes, 'toString');
        const entry = { bytes, mimeType: 'image/png', sizeBytes: 5, publicUrl: imageUrl };
        const first = await mediaStore.put({ ...entry, sessionId: 's' });
        const second = await mediaStore.put({ ...entry, sessionId: 's' });
        const third = await mediaStore.put({ ...entry, sessionId: 'other' });
        bytes.fill(0);
        expect(await mediaStore.getBase64(first)).toBe('aGVsbG8=');
        expect(await mediaStore.getBase64(first)).toBe('aGVsbG8=');
        expect(encode.mock.calls).toEqual([['base64'], ['base64'], ['base64']]);
        await mediaStore.delete('s');
        expect(await mediaStore.getPublicUrl(first)).toBeNull();
        expect(await mediaStore.getBase64(first)).toBeNull();
        expect(await mediaStore.getPublicUrl(second)).toBeNull();
        expect(await mediaStore.getBase64(second)).toBeNull();
        expect(await mediaStore.getPublicUrl(third)).toBe(imageUrl);
        expect(await mediaStore.getBase64(third)).toBe('aGVsbG8=');
    });
    it('supports reference transport without calling getPublicUrl or getBase64 and without charging base64 budget', async () => {
        const mediaStore = new InMemoryMediaStore();
        const put = vi.spyOn(mediaStore, 'put');
        const getBase64 = vi.spyOn(mediaStore, 'getBase64');
        const getUrl = vi.spyOn(mediaStore, 'getPublicUrl');
        const largeVideoBytes = Buffer.alloc(15 * MiB);
        const largeImageBytes = Buffer.alloc(15 * MiB);
        const { persisted, outbound } = await runRead(
            storeMedia({ ...video, bytes: largeVideoBytes }, { ...image, bytes: largeImageBytes }),
            { mediaStore, mediaInput: { video: 'reference', image: 'base64' } },
        );
        const [videoRef, imageRef] = persisted.media!;
        expect(put).toHaveBeenCalledTimes(2);
        expect(getUrl).not.toHaveBeenCalled();
        expect(getBase64.mock.calls).toEqual([[imageRef.mediaId]]);
        expect(outbound.resolvedMedia).toEqual([
            { ...video, mediaId: videoRef.mediaId, url: '' },
            { ...image, url: `data:image/png;base64,${largeImageBytes.toString('base64')}` },
        ]);
    });
    it.each([
        { label: 'missing bytes for reference transport', input: { ...video, publicUrl: videoUrl }, mediaInput: { video: 'reference' } as MediaInputConfig, error: 'requires bytes for video media' },
        { label: 'oversized reference input', input: { ...video, bytes: Buffer.alloc(20 * MiB + 1) }, mediaInput: { video: 'reference' } as MediaInputConfig, error: 'exceeded the 20 MiB request media budget' },
        { label: 'non-video modality for reference transport', input: { ...image, bytes: Buffer.from('img') }, mediaInput: { image: 'reference' } as MediaInputConfig, error: 'Reference transport is only supported for video media, not image.' },
    ])('validates reference transport on storeToolMedia: $label', async ({ input, mediaInput, error }) => {
        const mediaStore = new InMemoryMediaStore();
        const put = vi.spyOn(mediaStore, 'put');
        const { persisted } = await runRead(storeMedia(input), { mediaStore, mediaInput });
        expect(persisted.isError).toBe(true);
        expect(persisted.content).toContain(error);
        expect(put).not.toHaveBeenCalled();
    });
    it('degrades reference transport in resolveRequestMedia for non-video modality or blank mediaId', async () => {
        const mediaStore = new InMemoryMediaStore();
        const { outbound } = await runRead(
            read(async () => ({
                content: 'text',
                media: [
                    { ...image, mediaId: 'img_1', sizeBytes: 10 },
                    { ...video, mediaId: '   ', sizeBytes: 10 },
                ],
            })),
            { mediaStore, mediaInput: { image: 'reference', video: 'reference' } },
        );
        expect(outbound.resolvedMedia).toBeUndefined();
        expect(outbound.content).toContain('reference transport is only supported for video media');
        expect(outbound.content).toContain('video reference mediaId is missing');
    });

    describe('outer-loop Responses video_read', () => {
        afterEach(() => vi.unstubAllGlobals());

        it('runs read -> video_metadata_call -> video_read_call -> normal tool -> Turn 2 with omitFromToolDefinitions, timestamps, and byte-stable prefix', async () => {
            const requests: Array<Record<string, any>> = [];
            const sse = (items: unknown[], textDelta?: string) => {
                const events: Array<Record<string, unknown>> = items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item }));
                if (textDelta) events.push({ type: 'response.output_text.delta', output_index: items.length - 1, content_index: 0, delta: textDelta });
                events.push({ type: 'response.completed', response: { id: `r_${requests.length}`, status: 'completed', output: items } });
                return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
            };

            let videoId = '';
            vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => {
                requests.push(JSON.parse(init.body as string));
                switch (requests.length) {
                    case 1: return sse([{ id: 'fc_1', type: 'function_call', call_id: 'c_read', name: 'read', arguments: '{"path":"clip.mp4"}', status: 'completed' }]);
                    case 2: return sse([{ id: 'vmc_1', type: 'video_metadata_call', call_id: 'c_meta', execution: 'client', video_id: videoId, status: 'completed' }]);
                    case 3: return sse([{ id: 'vrc_1', type: 'video_read_call', call_id: 'c_vr', execution: 'client', video_id: videoId, start_seconds: 0, end_seconds: 3, status: 'completed' }]);
                    case 4: return sse([{ id: 'fc_2', type: 'function_call', call_id: 'c_note', name: 'note', arguments: '{"text":"cat"}', status: 'completed' }]);
                    case 5: return sse([{ id: 'm_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Orange cat.' }] }], 'Orange cat.');
                    default: return sse([{ id: 'm_2', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Orange.' }] }], 'Orange.');
                }
            }));

            const store = new MemoryStore([userEvent('What is in clip.mp4?')]);
            const client = new ResponsesClient({ apiKey: 'test', baseURL: 'https://api.example/v1', model: 'gpt-5.6', videoRead: true });
            const tools: Tool[] = [
                {
                    name: 'read', description: 'Read', inputSchema: { type: 'object', properties: {} },
                    execute: async (_i, ctx) => {
                        const ref = await ctx.storeMedia!({ type: 'video', mimeType: 'video/mp4', bytes: Buffer.from('mp4') });
                        videoId = ref.mediaId;
                        return { content: 'Attached', media: [ref] };
                    },
                },
                { name: 'note', description: 'Note', inputSchema: { type: 'object', properties: {} }, execute: async (i) => `Noted: ${String(i.text)}` },
                {
                    name: RESPONSES_VIDEO_METADATA_TOOL_NAME, description: 'Meta', inputSchema: { type: 'object', properties: {} }, omitFromToolDefinitions: true,
                    execute: async () => '{"duration_seconds":10,"width":1280,"height":720,"source_fps":30,"has_audio":true}',
                },
                {
                    name: RESPONSES_VIDEO_READ_TOOL_NAME, description: 'Read video', inputSchema: { type: 'object', properties: {} }, omitFromToolDefinitions: true,
                    execute: async (_i, ctx) => ({
                        content: '',
                        media: [
                            await ctx.storeMedia!({ type: 'image', mimeType: 'image/jpeg', bytes: Buffer.from('jpg0'), timestampSeconds: 0.5 }),
                            await ctx.storeMedia!({ type: 'audio', mimeType: 'audio/wav', bytes: Buffer.from('wav0'), startSeconds: 0 }),
                        ],
                    }),
                },
            ];

            const runtime = new AgentRuntime({ store, sessionId: 's', mediaStore: new InMemoryMediaStore(), mediaInput: { image: 'base64', audio: 'base64', video: 'reference' } });
            await runtime.run({ client, systemPrompt: 'Sys', tools });
            store.stored.push(userEvent('Color?'));
            await runtime.run({ client, systemPrompt: 'Sys', tools });

            expect(requests).toHaveLength(6);
            for (const req of requests) {
                expect(req.tools.map((t: Record<string, unknown>) => t.name ?? t.type)).toEqual(['read', 'note', 'video_read']);
            }
            const vrToolMsg = store.stored.find((m): m is ToolMessage => m.type === 'tool' && m.toolCallId === 'c_vr')!;
            expect(vrToolMsg.media).toEqual([
                { type: 'image', mediaId: expect.any(String), mimeType: 'image/jpeg', sizeBytes: 4, timestampSeconds: 0.5 },
                { type: 'audio', mediaId: expect.any(String), mimeType: 'audio/wav', sizeBytes: 4, startSeconds: 0 },
            ]);
            expect(JSON.stringify(vrToolMsg)).not.toContain('base64');
            expect(JSON.stringify(requests[5]!.input.slice(0, requests[4]!.input.length))).toBe(JSON.stringify(requests[4]!.input));
            expect(requests[5]!.input).toContainEqual({
                type: 'video_read_call_output', call_id: 'c_vr', execution: 'client', status: 'completed',
                output: {
                    frames: [{ timestamp_seconds: 0.5, image_url: `data:image/jpeg;base64,${Buffer.from('jpg0').toString('base64')}` }],
                    audio: { start_seconds: 0, audio_url: `data:audio/wav;base64,${Buffer.from('wav0').toString('base64')}` },
                },
            });
        });
    });

    describe('per-protocol media budgets and deterministic step-batch eviction', () => {
        const makeToolMsg = (id: string, refs: MediaRef[]): ToolMessage => ({
            type: 'tool',
            toolCallId: id,
            content: `result-${id}`,
            timestamp: new Date(0),
            media: refs,
        });

        it('keeps all base64 media append-only while totalBytes <= maxRequestMediaBytes', async () => {
            const mediaStore = new InMemoryMediaStore();
            vi.spyOn(mediaStore, 'getBase64').mockResolvedValue('AAAA');
            const messages = [0, 1, 2, 3].map(i => makeToolMsg(`t${i}`, [{ ...image, mediaId: `img-${i}`, sizeBytes: 10 * MiB }]));
            const out = await resolveRequestMedia(
                messages,
                mediaStore,
                { image: 'base64' },
                new AbortController().signal,
                { maxRequestMediaBytes: 46 * MiB, maxMediaItemBytes: 20 * MiB },
            );
            for (let i = 0; i < 4; i++) {
                const msg = out[i] as ToolMessage & { resolvedMedia?: unknown[] };
                expect(msg.resolvedMedia).toHaveLength(1);
                expect(msg.content).toBe(`result-t${i}`);
            }
        });

        it('keeps evicted prefix byte-for-byte stable across a full step window without mid-window double bust and evicts a full batch on step transition', async () => {
            const mediaStore = new InMemoryMediaStore();
            const getBase64 = vi.spyOn(mediaStore, 'getBase64').mockImplementation(async id => Buffer.from(id).toString('base64'));
            const limits: RequestMediaLimits = { maxRequestMediaBytes: 46 * MiB, maxMediaItemBytes: 20 * MiB };
            const signal = new AbortController().signal;

            // Turn 1: 5 x 10 MiB = 50 MiB (> 46 MiB). stepBytes = 23 MiB, keepLow = 23 MiB, dropTarget = 23 MiB.
            // Evicts forward until evictedSum >= 23 MiB: items 0, 1, 2 (30 MiB >= 23 MiB); keeps 3, 4 (20 MiB <= 46 MiB).
            const turn1Msgs = [0, 1, 2, 3, 4].map(i => makeToolMsg(`t${i}`, [{ ...image, mediaId: `img-${i}`, sizeBytes: 10 * MiB }]));
            const out1 = await resolveRequestMedia(turn1Msgs, mediaStore, { image: 'base64' }, signal, limits);
            for (const i of [0, 1, 2]) {
                expect((out1[i] as ToolMessage).content).toContain('exceeded 46 MiB request media budget');
                expect((out1[i] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toBeUndefined();
                expect(getBase64).not.toHaveBeenCalledWith(`img-${i}`);
            }
            expect((out1[3] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);
            expect((out1[4] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);

            // Turn 2: +10 MiB -> 60 MiB. dropTarget stays 23 MiB. Prefix [0..4] is byte-for-byte identical!
            const turn2Msgs = [...turn1Msgs, makeToolMsg('t5', [{ ...image, mediaId: 'img-5', sizeBytes: 10 * MiB }])];
            const out2 = await resolveRequestMedia(turn2Msgs, mediaStore, { image: 'base64' }, signal, limits);
            expect(JSON.stringify(out2.slice(0, out1.length))).toBe(JSON.stringify(out1));
            expect((out2[5] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);

            // Turn 3: +7 MiB -> 67 MiB (near upper edge of step window: 67 - 23 = 44 < 46).
            // dropTarget still 23 MiB -> zero mid-window double bust! Prefix [0..5] is byte-for-byte identical!
            const turn3Msgs = [...turn2Msgs, makeToolMsg('t6', [{ ...image, mediaId: 'img-6', sizeBytes: 7 * MiB }])];
            const out3 = await resolveRequestMedia(turn3Msgs, mediaStore, { image: 'base64' }, signal, limits);
            expect(JSON.stringify(out3.slice(0, out2.length))).toBe(JSON.stringify(out2));
            expect((out3[6] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);

            // Turn 4: +2 MiB -> 69 MiB. dropTarget jumps to 46 MiB -> evicts items 0..4 (50 MiB >= 46 MiB), keeps 5..7 (19 MiB).
            const turn4Msgs = [...turn3Msgs, makeToolMsg('t7', [{ ...image, mediaId: 'img-7', sizeBytes: 2 * MiB }])];
            const out4 = await resolveRequestMedia(turn4Msgs, mediaStore, { image: 'base64' }, signal, limits);
            for (const i of [0, 1, 2, 3, 4]) {
                const msg = out4[i] as ToolMessage & { resolvedMedia?: unknown[] };
                expect(msg.resolvedMedia).toBeUndefined();
                expect(msg.content).toContain('exceeded 46 MiB request media budget');
            }
            for (const i of [5, 6, 7]) {
                const msg = out4[i] as ToolMessage & { resolvedMedia?: unknown[] };
                expect(msg.resolvedMedia).toHaveLength(1);
            }
        });

        it('excludes single oversized items (> maxRequestMediaBytes) without inflating totalBytes to evict valid older media', async () => {
            const mediaStore = new InMemoryMediaStore();
            const getBase64 = vi.spyOn(mediaStore, 'getBase64').mockResolvedValue('AAAA');
            const messages = [
                makeToolMsg('t0', [{ ...image, mediaId: 'img-0', sizeBytes: 4 * MiB }]),
                makeToolMsg('t1', [{ ...image, mediaId: 'img-1', sizeBytes: 4 * MiB }]),
                makeToolMsg('t2', [{ ...image, mediaId: 'img-2', sizeBytes: 4 * MiB }]),
                makeToolMsg('t3', [{ ...image, mediaId: 'img-3', sizeBytes: 4 * MiB }]),
                makeToolMsg('t4', [{ ...image, mediaId: 'oversized', sizeBytes: 25 * MiB }]),
            ];
            const out = await resolveRequestMedia(
                messages,
                mediaStore,
                { image: 'base64' },
                new AbortController().signal,
                { maxRequestMediaBytes: 20 * MiB, maxMediaItemBytes: 20 * MiB },
            );
            for (const i of [0, 1, 2, 3]) {
                expect((out[i] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);
            }
            expect((out[4] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toBeUndefined();
            expect((out[4] as ToolMessage).content).toContain('exceeded 20 MiB request media budget');
            expect(getBase64).not.toHaveBeenCalledWith('oversized');
        });

        it('keeps the newest 1-byte item when maxRequestMediaBytes is 1', async () => {
            const mediaStore = new InMemoryMediaStore();
            vi.spyOn(mediaStore, 'getBase64').mockResolvedValue(Buffer.from('a').toString('base64'));
            const messages = [
                makeToolMsg('t0', [{ ...image, mediaId: 'b0', sizeBytes: 1 }]),
                makeToolMsg('t1', [{ ...image, mediaId: 'b1', sizeBytes: 1 }]),
            ];
            const out = await resolveRequestMedia(
                messages,
                mediaStore,
                { image: 'base64' },
                new AbortController().signal,
                { maxRequestMediaBytes: 1, maxMediaItemBytes: 1 },
            );
            expect((out[0] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toBeUndefined();
            expect((out[0] as ToolMessage).content).toContain('exceeded 1 B request media budget');
            expect((out[1] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);
        });

        it('applies the hard-cap guard when a huge item straddles dropTarget', async () => {
            const mediaStore = new InMemoryMediaStore();
            vi.spyOn(mediaStore, 'getBase64').mockResolvedValue('AAAA');
            const messages = [
                makeToolMsg('t0', [{ ...image, mediaId: 'huge', sizeBytes: 12 * MiB }]),
                makeToolMsg('t1', [{ ...image, mediaId: 'next', sizeBytes: 10 * MiB }]),
            ];
            // maxBytes = 20 MiB, stepBytes = 10 MiB, keepLow = 10 MiB, total = 22 MiB -> dropTarget = 10 MiB.
            // Item 0 has cumBytes = 12 MiB > 10 MiB, so hard-cap guard must still evict item 0.
            const out = await resolveRequestMedia(
                messages,
                mediaStore,
                { image: 'base64' },
                new AbortController().signal,
                { maxRequestMediaBytes: 20 * MiB, maxMediaItemBytes: 20 * MiB },
            );
            expect((out[0] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toBeUndefined();
            expect((out[0] as ToolMessage).content).toContain('exceeded 20 MiB request media budget');
            expect((out[1] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);
        });

        it('leaves url and reference media unaffected during base64 step-batch eviction and formats non-integer MiB limits', async () => {
            const mediaStore = new InMemoryMediaStore();
            vi.spyOn(mediaStore, 'getBase64').mockResolvedValue('AAAA');
            vi.spyOn(mediaStore, 'getPublicUrl').mockResolvedValue(imageUrl);
            const messages = [
                makeToolMsg('t0', [
                    { ...video, mediaId: 'vid-ref', sizeBytes: 15 * MiB },
                    { ...image, mediaId: 'img-0', sizeBytes: 1 * MiB },
                ]),
                makeToolMsg('t1', [
                    { type: 'audio', mimeType: 'audio/mpeg', mediaId: 'aud-url', sizeBytes: 50 * MiB },
                    { ...image, mediaId: 'img-1', sizeBytes: 1 * MiB },
                ]),
            ];
            const out = await resolveRequestMedia(
                messages,
                mediaStore,
                { image: 'base64', audio: 'url', video: 'reference' },
                new AbortController().signal,
                { maxRequestMediaBytes: 1.5 * MiB, maxMediaItemBytes: 1.5 * MiB },
            );
            const out0 = out[0] as ToolMessage & { resolvedMedia?: Array<{ type: string }> };
            const out1 = out[1] as ToolMessage & { resolvedMedia?: Array<{ type: string }> };
            expect(out0.resolvedMedia).toEqual([{ ...video, mediaId: 'vid-ref', url: '' }]);
            expect(out0.content).toContain('exceeded 1.5 MiB request media budget');
            expect(out1.resolvedMedia?.map(p => p.type)).toEqual(['audio', 'image']);
        });

        it('enforces client.getMediaLimits() for storeToolMedia item caps and request budgets in AgentRuntime', async () => {
            const mediaStore = new InMemoryMediaStore();
            const runWithLimits = async (limits: RequestMediaLimits, bytesSize: number) => {
                const store = new MemoryStore([userEvent('read')]);
                const client = new MockLLMClient([{ toolCalls: [toolCall('read')] }, { content: 'done' }]);
                client.getMediaLimits = () => limits;
                const runtime = new AgentRuntime({ store, sessionId: 's', mediaStore, mediaInput: { image: 'base64' } });
                await runtime.run({ client, systemPrompt: '', tools: [storeMedia({ ...image, bytes: Buffer.alloc(1), sizeBytes: bytesSize })] });
                return store.stored.find(m => m.type === 'tool')!;
            };

            // Item cap is min(maxMediaItemBytes, maxRequestMediaBytes) = 20 MiB even when request budget is 46 MiB.
            const rejectedAt20 = await runWithLimits({ maxRequestMediaBytes: 46 * MiB, maxMediaItemBytes: 20 * MiB }, 20 * MiB + 1);
            expect(rejectedAt20.isError).toBe(true);
            expect(rejectedAt20.content).toContain('exceeded the 20 MiB request media budget.');

            // Item cap shrinks to maxRequestMediaBytes (10 MiB) when smaller than maxMediaItemBytes (20 MiB).
            const rejectedAt10 = await runWithLimits({ maxRequestMediaBytes: 10 * MiB, maxMediaItemBytes: 20 * MiB }, 10 * MiB + 1);
            expect(rejectedAt10.isError).toBe(true);
            expect(rejectedAt10.content).toContain('exceeded the 10 MiB request media budget.');

            // Item cap grows when both limits are raised.
            const acceptedAt25 = await runWithLimits({ maxRequestMediaBytes: 46 * MiB, maxMediaItemBytes: 30 * MiB }, 25 * MiB);
            expect(acceptedAt25.isError).toBe(false);
            expect(acceptedAt25.media).toHaveLength(1);
        });

        it('persists durationSeconds on MediaRef via storeToolMedia and step-evicts base64 audio by cumulative duration without disturbing images', async () => {
            const mediaStore = new InMemoryMediaStore();
            const storedRef = await storeToolMedia(
                mediaStore,
                { type: 'audio', mimeType: 'audio/mp4', bytes: Buffer.alloc(1024), durationSeconds: 180.5 },
                's',
                () => ({ audio: 'base64' }),
            );
            expect(storedRef.durationSeconds).toBe(180.5);

            vi.spyOn(mediaStore, 'getBase64').mockResolvedValue('AAAA');
            // 5 audio clips x 300s (5 min each, small byte size) = 1500s > 1200s (20 min).
            // Step = 600s, keepLow = 600s -> dropTarget = 600s -> evicts clips 0 & 1 (600s), keeps clips 2, 3, 4 (900s) and image.
            const makeClips = (count: number) => [
                makeToolMsg('img', [{ ...image, mediaId: 'img-0', sizeBytes: 100 * 1024 }]),
                ...Array.from({ length: count }, (_, idx) =>
                    makeToolMsg(`a${idx}`, [{ type: 'audio' as const, mimeType: 'audio/mp4', mediaId: `aud-${idx}`, sizeBytes: 100 * 1024, durationSeconds: 300 }]),
                ),
            ];

            const out5 = await resolveRequestMedia(
                makeClips(5),
                mediaStore,
                { image: 'base64', audio: 'base64' },
                new AbortController().signal,
                { maxRequestMediaBytes: 46 * MiB, maxMediaItemBytes: 20 * MiB, maxRequestAudioDurationSeconds: 1200 },
            );
            // Image untouched
            expect((out5[0] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);
            // Clips 0 and 1 evicted in one half-window batch
            expect((out5[1] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toBeUndefined();
            expect((out5[1] as ToolMessage).content).toContain('exceeded 20 min request audio duration budget');
            expect((out5[2] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toBeUndefined();
            // Clips 2, 3, 4 kept (900s <= 1200s)
            expect((out5[3] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);
            expect((out5[4] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);
            expect((out5[5] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);

            // Adding a small 120s clip (total 1620s, dropTarget still 600s) keeps the exact same evicted prefix (clips 0 & 1) for prompt-cache stability.
            const out5PlusSmall = await resolveRequestMedia(
                [...makeClips(5), makeToolMsg('a5s', [{ type: 'audio', mimeType: 'audio/mp4', mediaId: 'aud-5s', sizeBytes: 50 * 1024, durationSeconds: 120 }])],
                mediaStore,
                { image: 'base64', audio: 'base64' },
                new AbortController().signal,
                { maxRequestMediaBytes: 46 * MiB, maxMediaItemBytes: 20 * MiB, maxRequestAudioDurationSeconds: 1200 },
            );
            expect((out5PlusSmall[1] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toBeUndefined();
            expect((out5PlusSmall[2] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toBeUndefined();
            expect((out5PlusSmall[3] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);
            expect((out5PlusSmall[6] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);

            // Single over-cap audio is evicted alone without harming other valid audio; undated audio & url audio are unaffected; invalid durations ignored on store.
            const ignoredInvalid = await storeToolMedia(
                mediaStore,
                { type: 'audio', mimeType: 'audio/mp4', bytes: Buffer.alloc(1024), durationSeconds: 0 },
                's',
                () => ({ audio: 'base64' }),
            );
            expect(ignoredInvalid.durationSeconds).toBeUndefined();

            const mixedOut = await resolveRequestMedia(
                [
                    makeToolMsg('huge-aud', [{ type: 'audio', mimeType: 'audio/mp4', mediaId: 'aud-huge', sizeBytes: 100 * 1024, durationSeconds: 1500 }]),
                    makeToolMsg('undated-aud', [{ type: 'audio', mimeType: 'audio/mp4', mediaId: 'aud-undated', sizeBytes: 100 * 1024 }]),
                    makeToolMsg('ok-aud', [{ type: 'audio', mimeType: 'audio/mp4', mediaId: 'aud-ok', sizeBytes: 100 * 1024, durationSeconds: 600 }]),
                ],
                mediaStore,
                { audio: 'base64' },
                new AbortController().signal,
                { maxRequestMediaBytes: 46 * MiB, maxMediaItemBytes: 20 * MiB, maxRequestAudioDurationSeconds: 1200 },
            );
            expect((mixedOut[0] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toBeUndefined();
            expect((mixedOut[0] as ToolMessage).content).toContain('exceeded 20 min request audio duration budget');
            expect((mixedOut[1] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);
            expect((mixedOut[2] as ToolMessage & { resolvedMedia?: unknown[] }).resolvedMedia).toHaveLength(1);
        });
    });
});
