import type { AgentMessage, EventMessage, MediaInputConfig, MediaRef, OutboundAgentMessage, ResolvedMediaPart, ToolMessage } from '@nia-teams/ai/protocol';
import type { MediaScope, MediaStore, StoreMediaInput, StoreMediaResult } from './types.js';

export const DEFAULT_MAX_REQUEST_MEDIA_BYTES = 20 * 1024 * 1024;

function isHttpsUrl(value: string | null | undefined): value is string {
    return typeof value === 'string' && /^https:\/\//i.test(value) && URL.canParse(value);
}

function budgetLabel(maxBytes: number): string {
    return maxBytes === DEFAULT_MAX_REQUEST_MEDIA_BYTES ? '20 MiB' : `${maxBytes} byte`;
}

export async function storeToolMedia(store: MediaStore, input: StoreMediaInput, scope: MediaScope,
    currentMediaInput: () => MediaInputConfig | undefined, maxBytes: number): Promise<StoreMediaResult> {
    try {
        const { bytes, publicUrl, type, mimeType } = input;
        if (!bytes && !publicUrl)
            return { ok: false, error: 'Media requires bytes or a public URL.' };
        if (publicUrl !== undefined && !isHttpsUrl(publicUrl))
            return { ok: false, error: 'Media requires an HTTPS public URL.' };
        const sizeBytes = input.sizeBytes ?? bytes?.byteLength ?? 0;
        if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
            return { ok: false, error: 'Media size must be a non-negative integer.' };
        const transport = currentMediaInput()?.[type];
        if (!transport)
            return { ok: false, error: `The current model does not support ${type} media.` };
        if (transport === 'base64') {
            if (!bytes)
                return { ok: false, error: `The current model requires bytes for ${type} media.` };
            if (sizeBytes > maxBytes || bytes.byteLength > maxBytes)
                return { ok: false, error: `${type} media exceeded the ${budgetLabel(maxBytes)} request media budget.` };
        }
        const mediaId = await store.put({ bytes, publicUrl, mimeType, sizeBytes, scope });
        // Verify the URL is available now so the tool can report the failure. The store owns lazy upload and URL refresh.
        if (transport === 'url') {
            const url = await store.getPublicUrl(mediaId).catch(() => null);
            if (!isHttpsUrl(url))
                return { ok: false, error: `The media store could not provide a public URL for ${type} media.` };
        }
        return { ok: true, media: { type, mediaId, mimeType, sizeBytes } };
    }
    catch {
        return { ok: false, error: 'The media store could not save the media.' };
    }
}

export function hasMediaRefs(message: AgentMessage): message is (EventMessage | ToolMessage) & { media: MediaRef[] } {
    return (message.type === 'tool' || message.type === 'event') && !!message.media?.length;
}

export async function resolveRequestMedia(messages: AgentMessage[], store: MediaStore | undefined,
    mediaInput: MediaInputConfig | undefined, maxBytes: number, signal: AbortSignal): Promise<OutboundAgentMessage[]> {
    const outbound: OutboundAgentMessage[] = [...messages];
    let remaining = maxBytes;
    const overBudget = `exceeded ${budgetLabel(maxBytes)} request media budget`;
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (!hasMediaRefs(message))
            continue;
        const { media, ...messageWithoutRefs } = message;
        const resolvedMedia: ResolvedMediaPart[] = [];
        const notes: string[] = [];
        for (const { type, mediaId, mimeType, sizeBytes } of media) {
            signal.throwIfAborted();
            const transport = mediaInput?.[type];
            let unavailable: string;
            try {
                if (!store) {
                    unavailable = 'no media store is configured';
                }
                else if (transport === 'url') {
                    const url = await store.getPublicUrl(mediaId);
                    if (isHttpsUrl(url)) {
                        resolvedMedia.push({ type, url, mimeType });
                        continue;
                    }
                    unavailable = `${type} public URL is missing or expired`;
                }
                else if (transport === 'base64') {
                    if (sizeBytes > remaining) {
                        unavailable = overBudget;
                    }
                    else {
                        const bytes = await store.getBytes(mediaId);
                        if (!bytes) {
                            unavailable = `${type} bytes are missing or expired`;
                        }
                        else if (bytes.byteLength > remaining) {
                            unavailable = overBudget;
                        }
                        else {
                            resolvedMedia.push({ type, url: `data:${mimeType};base64,${bytes.toString('base64')}`, mimeType });
                            remaining -= bytes.byteLength;
                            continue;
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
