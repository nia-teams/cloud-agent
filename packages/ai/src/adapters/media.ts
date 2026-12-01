import type { ResolvedMediaPart } from '../protocol/types.js';

export function parseMediaUrl(url: string): { type: 'url'; url: string } | { type: 'base64'; media_type: string; data: string } {
    if (/^https:\/\//i.test(url) && URL.canParse(url))
        return { type: 'url', url };
    const dataUri = /^data:([^;,]+)(?:;[^;,]+)*;base64,([A-Za-z0-9+/]*={0,2})$/i.exec(url);
    if (!dataUri || !dataUri[2].length || dataUri[2].length % 4 !== 0)
        throw new Error('Resolved media requires an HTTPS URL or a base64 data URI');
    return { type: 'base64', media_type: dataUri[1], data: dataUri[2] };
}

export function audioFormat(mimeType: string): 'mp3' | 'wav' {
    switch (mimeType.split(';', 1)[0].trim().toLowerCase()) {
        case 'audio/mpeg':
        case 'audio/mp3':
            return 'mp3';
        case 'audio/wav':
        case 'audio/wave':
        case 'audio/x-wav':
        case 'audio/vnd.wave':
            return 'wav';
        default:
            throw new Error('Native input audio requires MP3 or WAV');
    }
}

export function unsupportedMedia(protocol: string, type: ResolvedMediaPart['type']): Error {
    return new Error(`${protocol} does not support ${type} media in tool results`);
}
