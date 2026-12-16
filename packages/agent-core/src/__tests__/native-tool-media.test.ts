import { describe, expect, it, vi } from 'vitest';
import { AgentRuntime, InMemoryMediaStore } from '../index.js';
import type { AgentRuntimeConfig, MediaInputConfig, MediaRef, StoreMediaInput, Tool, ToolMessage } from '../index.js';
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
});
