import { getDefaultMediaLimitsForProvider, type RequestMediaLimits } from '../protocol/index.js';

function assertPositiveSafeInteger(value: number, fieldName: string): number {
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`${fieldName} must be a positive safe integer`);
    }
    return value;
}

export function resolveClientMediaLimits(
    provider: string,
    overrides?: Partial<RequestMediaLimits>,
): RequestMediaLimits {
    const defaults = getDefaultMediaLimitsForProvider(provider);
    return {
        maxRequestMediaBytes: overrides?.maxRequestMediaBytes !== undefined
            ? assertPositiveSafeInteger(overrides.maxRequestMediaBytes, 'maxRequestMediaBytes')
            : defaults.maxRequestMediaBytes,
        maxMediaItemBytes: overrides?.maxMediaItemBytes !== undefined
            ? assertPositiveSafeInteger(overrides.maxMediaItemBytes, 'maxMediaItemBytes')
            : defaults.maxMediaItemBytes,
    };
}
