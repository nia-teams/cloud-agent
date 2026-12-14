import { describe, expect, it } from 'vitest';
import {
    CitationMarkupStreamSanitizer,
    stripCitationMarkup,
    stripCitationMarkupFromToolInput,
} from '../clients/citation-markup.js';

describe('citation markup sanitizer', () => {
    describe('stripCitationMarkup', () => {
        it('strips single-ID and multi-ID private-use citation markers', () => {
            expect(stripCitationMarkup('Hello\uE200cite\uE202turn0search0\uE201 world')).toBe('Hello world');
            expect(
                stripCitationMarkup('Fact A\uE200cite\uE202turn0search0\uE202turn0search2\uE201 and Fact B\uE200file-cite\uE202doc_1-a\uE201.'),
            ).toBe('Fact A and Fact B.');
        });

        it('preserves unrelated PUA characters and incomplete/malformed markers', () => {
            const iconFont = 'Icon \uE001 \uE100 \uE201 \uE202 \uE203 \uF000';
            expect(stripCitationMarkup(iconFont)).toBe(iconFont);

            const unclosed = 'Trailing \uE200cite\uE202turn0search0';
            expect(stripCitationMarkup(unclosed)).toBe(unclosed);

            const missingSep = 'No sep \uE200cite\uE201 ok';
            expect(stripCitationMarkup(missingSep)).toBe(missingSep);

            const emptyId = 'Empty id \uE200cite\uE202\uE201 ok';
            expect(stripCitationMarkup(emptyId)).toBe(emptyId);

            const loneStart = 'Lone \uE200 marker';
            expect(stripCitationMarkup(loneStart)).toBe(loneStart);
        });
    });

    describe('stripCitationMarkupFromToolInput', () => {
        it('returns original string verbatim when no citation markup is present', () => {
            const formatted = '{ "query": "plain text", "icon": "\uE001", "count": 2 }';
            expect(stripCitationMarkupFromToolInput(formatted)).toBe(formatted);
        });

        it('recursively strips raw and JSON-escaped markers from nested objects and arrays', () => {
            const rawJson = JSON.stringify({
                query: 'hello\uE200cite\uE202turn0search0\uE201',
                nested: {
                    items: [
                        1,
                        true,
                        null,
                        'item\uE200cite\uE202turn1search0\uE202turn1search1\uE201!',
                        { note: 'keep \uE001 and strip\uE200entity\uE202id_9\uE201' },
                    ],
                },
            });
            expect(JSON.parse(stripCitationMarkupFromToolInput(rawJson))).toEqual({
                query: 'hello',
                nested: {
                    items: [1, true, null, 'item!', { note: 'keep \uE001 and strip' }],
                },
            });

            const escapedJson = '{"upper":"a\\uE200cite\\uE202turn0search0\\uE201b","lower":"c\\ue200cite\\ue202turn0search1\\ue201d"}';
            expect(JSON.parse(stripCitationMarkupFromToolInput(escapedJson))).toEqual({
                upper: 'ab',
                lower: 'cd',
            });
        });

        it('respects backslash parity in both valid JSON and malformed JSON fallback', () => {
            // Even backslashes before uE200 (2 backslashes => literal \uE200 in JSON): preserve verbatim
            const literalEscaped = '{"text":"literal \\\\uE200cite\\\\uE202turn0search0\\\\uE201"}';
            expect(stripCitationMarkupFromToolInput(literalEscaped)).toBe(literalEscaped);

            // Odd backslashes before uE200 (3 backslashes => literal \ + active \uE200): strip citation, keep \\
            const oddValid = '{"text":"slash \\\\\\uE200cite\\uE202turn0search0\\uE201"}';
            expect(stripCitationMarkupFromToolInput(oddValid)).toBe('{"text":"slash \\\\"}');
            expect(JSON.parse(stripCitationMarkupFromToolInput(oddValid))).toEqual({ text: 'slash \\' });

            // Malformed JSON fallback: strip active escapes and raw markers, preserve even-backslash literals
            const malformedActive = '{"a":"x\\uE200cite\\uE202turn0search0\\uE201y", "b":"z\uE200cite\uE202s1\uE201"';
            expect(stripCitationMarkupFromToolInput(malformedActive)).toBe('{"a":"xy", "b":"z"');

            const malformedEvenSlash = '{"a":"keep \\\\uE200cite\\uE202turn0search0\\uE201"';
            expect(stripCitationMarkupFromToolInput(malformedEvenSlash)).toBe(malformedEvenSlash);

            const malformedOddSlash = '{"a":"keep \\\\\\uE200cite\\uE202turn0search0\\uE201"';
            expect(stripCitationMarkupFromToolInput(malformedOddSlash)).toBe('{"a":"keep \\\\"');

            const malformedFourSlash = '{"a":"keep \\\\\\\\uE200cite\\uE202turn0search0\\uE201"';
            expect(stripCitationMarkupFromToolInput(malformedFourSlash)).toBe(malformedFourSlash);
        });
    });

    describe('CitationMarkupStreamSanitizer', () => {
        it('strips raw markers split across arbitrary chunk boundaries', () => {
            const full = 'Alpha \uE200cite\uE202turn0search0\uE202turn0search1\uE201 Beta \uE200cite\uE202s2\uE201 Gamma';
            const expected = 'Alpha  Beta  Gamma';

            // Feed 1 char at a time
            const charByChar = new CitationMarkupStreamSanitizer();
            let out = '';
            for (const ch of full) {
                out += charByChar.push('m0', ch);
            }
            out += charByChar.flush('m0');
            expect(out).toBe(expected);

            // Feed arbitrary multi-char chunks
            const chunked = new CitationMarkupStreamSanitizer();
            const pieces = ['Alpha \uE200ci', 'te\uE202turn0', 'search0\uE202turn0search1\uE201 Be', 'ta \uE200', 'cite\uE202s2\uE201 Gamma'];
            const emitted = pieces.map((p) => chunked.push('m0', p)).join('') + chunked.flush('m0');
            expect(emitted).toBe(expected);
        });

        it('flushes unclosed trailing fragments on flush and flushAll without losing characters', () => {
            const sanitizer = new CitationMarkupStreamSanitizer();
            expect(sanitizer.push('a', 'Hello \uE200cite\uE202turn0')).toBe('Hello ');
            expect(sanitizer.flush('a')).toBe('\uE200cite\uE202turn0');
            expect(sanitizer.flush('a')).toBe('');

            expect(sanitizer.push('b', 'One \uE200ci')).toBe('One ');
            expect(sanitizer.push('c', 'Two \uE200cite\uE202')).toBe('Two ');
            expect(sanitizer.push('d', 'Clean')).toBe('Clean');
            const flushed = sanitizer.flushAll();
            expect(flushed).toEqual(new Map([
                ['b', '\uE200ci'],
                ['c', '\uE200cite\uE202'],
            ]));
            expect(sanitizer.flushAll().size).toBe(0);
        });

        it('flushes matching keys via flushPrefix and leaves other prefixes intact', () => {
            const sanitizer = new CitationMarkupStreamSanitizer();
            expect(sanitizer.push('0:0', 'A\uE200ci')).toBe('A');
            expect(sanitizer.push('0:1', 'B\uE200cite\uE202s0')).toBe('B');
            expect(sanitizer.push('0:2', 'Clean')).toBe('Clean');
            expect(sanitizer.push('1:0', 'C\uE200part')).toBe('C');

            expect(sanitizer.flushPrefix('0:')).toEqual(['\uE200ci', '\uE200cite\uE202s0']);
            expect(sanitizer.flushPrefix('0:')).toEqual([]);
            expect(sanitizer.flushPrefix('1:')).toEqual(['\uE200part']);

            expect(sanitizer.push('2:0', 'D\uE200x')).toBe('D');
            expect(sanitizer.push('3:0', 'E\uE200y')).toBe('E');
            expect(sanitizer.flushPrefix('')).toEqual(['\uE200x', '\uE200y']);
            expect(sanitizer.flushAll().size).toBe(0);
        });

        it('releases immediately when a buffered raw prefix turns invalid', () => {
            const sanitizer = new CitationMarkupStreamSanitizer();
            expect(sanitizer.push('a', 'Icon \uE200cite')).toBe('Icon ');
            // Completing with \uE201 (no \uE202 separator) is invalid, so it must be emitted intact
            expect(sanitizer.push('a', '\uE201 rest')).toBe('\uE200cite\uE201 rest');
            expect(sanitizer.flush('a')).toBe('');
        });

        it('strips JSON-escaped markers split across backslash boundaries in JSON mode', () => {
            const sanitizer = new CitationMarkupStreamSanitizer({ json: true });
            const chunks = [
                '{"q":"hello\\',
                'uE200cite\\',
                'uE202turn0search0\\',
                'ue201"}',
            ];
            let out = '';
            for (const c of chunks) {
                out += sanitizer.push('fc0', c);
            }
            out += sanitizer.flush('fc0');
            expect(out).toBe('{"q":"hello"}');
        });

        it('respects even vs odd backslash parity across chunks in JSON mode', () => {
            // Even backslashes (2): \\uE200... must be preserved
            const evenSanitizer = new CitationMarkupStreamSanitizer({ json: true });
            const evenChunks = ['{"q":"\\', '\\', 'uE200cite\\uE202turn0search0\\uE201"}'];
            let evenOut = '';
            for (const c of evenChunks) {
                evenOut += evenSanitizer.push('fc0', c);
            }
            evenOut += evenSanitizer.flush('fc0');
            expect(evenOut).toBe('{"q":"\\\\uE200cite\\uE202turn0search0\\uE201"}');

            // Odd backslashes (3): \\\uE200... must preserve \\ and strip citation
            const oddSanitizer = new CitationMarkupStreamSanitizer({ json: true });
            const oddChunks = ['{"q":"\\', '\\', '\\', 'uE200cite\\uE202turn0search0\\uE201"}'];
            let oddOut = '';
            for (const c of oddChunks) {
                oddOut += oddSanitizer.push('fc0', c);
            }
            oddOut += oddSanitizer.flush('fc0');
            expect(oddOut).toBe('{"q":"\\\\"}');

            // Single-char streaming for mixed raw & escaped JSON with normal escapes (\n, \")
            const mixed = '{"msg":"line1\\n\\"quoted\\" \\\\uE200cite\\uE202keep\\uE201 real\\ue200cite\\uE202drop\\uE201 raw\uE200cite\uE202drop2\uE201"}';
            const expected = '{"msg":"line1\\n\\"quoted\\" \\\\uE200cite\\uE202keep\\uE201 real raw"}';
            const charSanitizer = new CitationMarkupStreamSanitizer({ json: true });
            let mixedOut = '';
            for (const ch of mixed) {
                mixedOut += charSanitizer.push('fc1', ch);
            }
            mixedOut += charSanitizer.flush('fc1');
            expect(mixedOut).toBe(expected);
            expect(JSON.parse(mixedOut)).toEqual({
                msg: 'line1\n"quoted" \\uE200cite\uE202keep\uE201 real raw',
            });
        });

        it('flushes unclosed JSON escape prefix at end of stream without dropping characters', () => {
            const sanitizer = new CitationMarkupStreamSanitizer({ json: true });
            expect(sanitizer.push('fc0', '{"a":"trail\\uE20')).toBe('{"a":"trail');
            expect(sanitizer.flush('fc0')).toBe('\\uE20');
        });
    });
});
