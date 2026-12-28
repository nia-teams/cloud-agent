import {
    DEFAULT_MAX_MEDIA_ITEM_BYTES,
    DEFAULT_MAX_REQUEST_MEDIA_BYTES,
    type AgentMessage,
    type EventMessage,
    type MediaInputConfig,
    type MediaRef,
    type OutboundAgentMessage,
    type RequestMediaLimits,
    type ResolvedMediaPart,
    type ToolMessage,
} from '@nia-teams/ai/protocol';
import type { MediaStore, StoreMediaInput } from './types.js';

const MiB = 1024 * 1024;

function isHttpsUrl(value: string | null | undefined): value is string {
    return typeof value === 'string' && /^https:\/\//i.test(value) && URL.canParse(value);
}

function normalizePositiveLimit(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function normalizePositiveFinite(value: number | undefined): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function resolveEffectiveMediaLimits(limits?: Partial<RequestMediaLimits>): RequestMediaLimits {
    const maxRequestAudioDurationSeconds = normalizePositiveFinite(limits?.maxRequestAudioDurationSeconds);
    return {
        maxRequestMediaBytes: normalizePositiveLimit(limits?.maxRequestMediaBytes, DEFAULT_MAX_REQUEST_MEDIA_BYTES),
        maxMediaItemBytes: normalizePositiveLimit(limits?.maxMediaItemBytes, DEFAULT_MAX_MEDIA_ITEM_BYTES),
        ...(maxRequestAudioDurationSeconds !== undefined ? { maxRequestAudioDurationSeconds } : {}),
    };
}

function formatDurationSeconds(seconds: number): string {
    if (seconds % 60 === 0) {
        return `${seconds / 60} min`;
    }
    const rounded = Number(seconds.toFixed(1));
    return rounded > 0 ? `${rounded}s` : `${seconds}s`;
}

function selectStepBatchEvictions(
    items: ReadonlyArray<{ key: string; cost: number }>,
    maxBudget: number,
): Set<string> {
    const evicted = new Set<string>();
    const kept: Array<{ key: string; cost: number }> = [];
    let totalCost = 0;
    for (const item of items) {
        if (item.cost > maxBudget) {
            evicted.add(item.key);
            continue;
        }
        totalCost += item.cost;
        kept.push(item);
    }
    if (totalCost > maxBudget) {
        const step = maxBudget >= 1 ? Math.max(1, Math.floor(maxBudget / 2)) : maxBudget / 2;
        const keepLow = Math.max(maxBudget >= 1 ? 1 : maxBudget / 2, maxBudget - step);
        const dropTarget = Math.floor((totalCost - keepLow) / step) * step;
        let evictedCount = 0;
        let evictedSum = 0;
        let remainingSum = totalCost;
        while (evictedCount < kept.length && evictedSum < dropTarget) {
            const item = kept[evictedCount];
            evicted.add(item.key);
            evictedSum += item.cost;
            remainingSum -= item.cost;
            evictedCount++;
        }
        while (evictedCount < kept.length && remainingSum > maxBudget) {
            const item = kept[evictedCount];
            evicted.add(item.key);
            remainingSum -= item.cost;
            evictedCount++;
        }
    }
    return evicted;
}

function formatBudgetBytes(bytes: number): string {
    const mib = bytes / MiB;
    if (bytes % MiB === 0) {
        return `${mib} MiB`;
    }
    const rounded = Number(mib.toFixed(2));
    if (rounded > 0) {
        return `${rounded} MiB`;
    }
    return `${bytes} B`;
}

export async function storeToolMedia(
    store: MediaStore,
    input: StoreMediaInput,
    sessionId: string,
    currentMediaInput: () => MediaInputConfig | undefined,
    limits?: Partial<RequestMediaLimits>,
): Promise<MediaRef> {
    const { bytes, publicUrl, type, mimeType } = input;
    if (!bytes && !publicUrl)
        throw new Error('Media requires bytes or a public URL.');
    if (publicUrl !== undefined && !isHttpsUrl(publicUrl))
        throw new Error('Media requires an HTTPS public URL.');
    const sizeBytes = input.sizeBytes ?? bytes?.byteLength ?? 0;
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
        throw new Error('Media size must be a non-negative integer.');
    const transport = currentMediaInput()?.[type];
    if (!transport)
        throw new Error(`The current model does not support ${type} media.`);
    if (transport === 'reference' && type !== 'video')
        throw new Error(`Reference transport is only supported for video media, not ${type}.`);
    if (transport === 'base64' || transport === 'reference') {
        if (!bytes)
            throw new Error(`The current model requires bytes for ${type} media.`);
        const effectiveLimits = resolveEffectiveMediaLimits(limits);
        const effectiveItemLimit = Math.min(effectiveLimits.maxMediaItemBytes, effectiveLimits.maxRequestMediaBytes);
        if (sizeBytes > effectiveItemLimit || bytes.byteLength > effectiveItemLimit)
            throw new Error(`${type} media exceeded the ${formatBudgetBytes(effectiveItemLimit)} request media budget.`);
    }
    let mediaId: string;
    try {
        mediaId = await store.put({ bytes, publicUrl, mimeType, sizeBytes, sessionId });
    }
    catch {
        throw new Error('The media store could not save the media.');
    }
    // Verify the URL now; the store owns lazy upload and URL refresh.
    if (transport === 'url') {
        let url: string | null;
        try {
            url = await store.getPublicUrl(mediaId);
        }
        catch {
            url = null;
        }
        if (!isHttpsUrl(url))
            throw new Error(`The media store could not provide a public URL for ${type} media.`);
    }
    return {
        type,
        mediaId,
        mimeType,
        sizeBytes,
        ...(typeof input.durationSeconds === 'number' && Number.isFinite(input.durationSeconds) && input.durationSeconds > 0 ? { durationSeconds: input.durationSeconds } : {}),
        ...(typeof input.timestampSeconds === 'number' && Number.isFinite(input.timestampSeconds) ? { timestampSeconds: input.timestampSeconds } : {}),
        ...(typeof input.startSeconds === 'number' && Number.isFinite(input.startSeconds) ? { startSeconds: input.startSeconds } : {}),
    };
}

export function hasMediaRefs(message: AgentMessage): message is (EventMessage | ToolMessage) & { media: MediaRef[] } {
    return (message.type === 'tool' || message.type === 'event') && !!message.media?.length;
}

export async function resolveRequestMedia(
    messages: AgentMessage[],
    store: MediaStore | undefined,
    mediaInput: MediaInputConfig | undefined,
    signal: AbortSignal,
    limits?: Partial<RequestMediaLimits>,
): Promise<OutboundAgentMessage[]> {
    const outbound: OutboundAgentMessage[] = [...messages];
    const { maxRequestMediaBytes: maxBytes, maxRequestAudioDurationSeconds: maxAudioDuration } = resolveEffectiveMediaLimits(limits);
    const overBudget = `exceeded ${formatBudgetBytes(maxBytes)} request media budget`;
    const overAudioDurationBudget = maxAudioDuration !== undefined
        ? `exceeded ${formatDurationSeconds(maxAudioDuration)} request audio duration budget`
        : overBudget;

    // Deterministic forward step-batch eviction for base64 media:
    // keeps the evicted prefix byte-for-byte stable across turns within each step window.
    let evictedByBytes = new Set<string>();
    let evictedByAudioDuration = new Set<string>();
    if (store) {
        const base64Items: Array<{ key: string; cost: number }> = [];
        for (let i = 0; i < messages.length; i++) {
            const message = messages[i];
            if (!hasMediaRefs(message))
                continue;
            for (let j = 0; j < message.media.length; j++) {
                const ref = message.media[j];
                if (mediaInput?.[ref.type] !== 'base64')
                    continue;
                const itemBytes = Number.isFinite(ref.sizeBytes) && ref.sizeBytes > 0 ? ref.sizeBytes : 0;
                base64Items.push({ key: `${i}:${j}`, cost: itemBytes });
            }
        }
        evictedByBytes = selectStepBatchEvictions(base64Items, maxBytes);

        if (maxAudioDuration !== undefined) {
            const audioDurationItems: Array<{ key: string; cost: number }> = [];
            for (let i = 0; i < messages.length; i++) {
                const message = messages[i];
                if (!hasMediaRefs(message))
                    continue;
                for (let j = 0; j < message.media.length; j++) {
                    const key = `${i}:${j}`;
                    if (evictedByBytes.has(key))
                        continue;
                    const ref = message.media[j];
                    if (ref.type !== 'audio' || mediaInput?.audio !== 'base64')
                        continue;
                    if (typeof ref.durationSeconds === 'number' && Number.isFinite(ref.durationSeconds) && ref.durationSeconds > 0) {
                        audioDurationItems.push({ key, cost: ref.durationSeconds });
                    }
                }
            }
            evictedByAudioDuration = selectStepBatchEvictions(audioDurationItems, maxAudioDuration);
        }
    }

    let remaining = maxBytes;
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (!hasMediaRefs(message))
            continue;
        const { media, ...messageWithoutRefs } = message;
        const resolvedMedia: ResolvedMediaPart[] = [];
        const notes: string[] = [];
        for (let j = 0; j < media.length; j++) {
            const { type, mediaId, mimeType, sizeBytes, timestampSeconds, startSeconds } = media[j];
            signal.throwIfAborted();
            const timing = {
                ...(typeof timestampSeconds === 'number' && Number.isFinite(timestampSeconds) ? { timestampSeconds } : {}),
                ...(typeof startSeconds === 'number' && Number.isFinite(startSeconds) ? { startSeconds } : {}),
            };
            const transport = mediaInput?.[type];
            let unavailable: string;
            try {
                if (!store) {
                    unavailable = 'no media store is configured';
                }
                else if (transport === 'reference') {
                    if (type !== 'video') {
                        unavailable = 'reference transport is only supported for video media';
                    }
                    else if (typeof mediaId !== 'string' || mediaId.trim().length === 0) {
                        unavailable = 'video reference mediaId is missing';
                    }
                    else {
                        resolvedMedia.push({ type, mediaId, mimeType, url: '' });
                        continue;
                    }
                }
                else if (transport === 'url') {
                    const url = await store.getPublicUrl(mediaId);
                    if (isHttpsUrl(url)) {
                        resolvedMedia.push({ type, url, mimeType, ...timing });
                        continue;
                    }
                    unavailable = `${type} public URL is missing or expired`;
                }
                else if (transport === 'base64') {
                    const key = `${i}:${j}`;
                    if (evictedByBytes.has(key) || sizeBytes > remaining) {
                        unavailable = overBudget;
                    }
                    else if (evictedByAudioDuration.has(key)) {
                        unavailable = overAudioDurationBudget;
                    }
                    else {
                        const base64 = await store.getBase64(mediaId);
                        if (!base64) {
                            unavailable = `${type} base64 is missing or expired`;
                        }
                        else if (base64.length > Math.ceil(remaining / 3) * 4) {
                            unavailable = overBudget;
                        }
                        else {
                            // Base64 bodies that share an encoded length can differ by up to two decoded bytes.
                            const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
                            const decodedBytes = Math.floor((base64.length - padding) * 3 / 4);
                            if (decodedBytes > remaining) {
                                unavailable = overBudget;
                            }
                            else {
                                resolvedMedia.push({ type, url: `data:${mimeType};base64,${base64}`, mimeType, ...timing });
                                remaining -= decodedBytes;
                                continue;
                            }
                        }
                    }
                }
                else {
                    unavailable = `the current model does not support ${type} media`;
                }
            }
            catch {
                unavailable = `the media store could not resolve ${type} media`;
            }
            notes.push(`[Media unavailable: ${unavailable}. Call read again or continue based on text.]`);
        }
        outbound[i] = {
            ...messageWithoutRefs,
            content: [messageWithoutRefs.content, ...notes].filter(Boolean).join('\n\n'),
            ...(resolvedMedia.length ? { resolvedMedia } : {}),
        };
    }
    return outbound;
}
