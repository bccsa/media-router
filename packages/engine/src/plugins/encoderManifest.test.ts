import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./gstInspect.js', () => ({ probeGstElement: vi.fn() }));

import { probeGstElement } from './gstInspect.js';
import {
    probeEncoderAvailability,
    applyEncoderAvailabilityToManifest,
} from './encoderManifest.js';
import { ENCODER_ELEMENTS } from './encoderElements.js';

const probeMock = probeGstElement as unknown as ReturnType<typeof vi.fn>;

function setProbe(available: Record<string, boolean>) {
    probeMock.mockImplementation(async (name: string) => !!available[name]);
}

describe('probeEncoderAvailability', () => {
    beforeEach(() => probeMock.mockReset());

    it('lists the installed impls per codec, in element-table order', async () => {
        setProbe({
            v4l2h264enc: true,
            x264enc: true,
            v4l2h265enc: false,
            x265enc: true,
            vah265enc: false,
            svtav1enc: false,
        });
        const availability = await probeEncoderAvailability(ENCODER_ELEMENTS);
        expect(availability).toEqual({
            h264: ['v4l2', 'software'],
            h265: ['software'],
            av1: [],
        });
    });

    it('includes VA-API when its elements probe true', async () => {
        setProbe({ vah264enc: true, vah265enc: true, vaav1enc: true });
        const availability = await probeEncoderAvailability(ENCODER_ELEMENTS);
        expect(availability).toEqual({ h264: ['va'], h265: ['va'], av1: ['va'] });
    });

    it('returns all-empty when nothing is installed', async () => {
        setProbe({});
        const availability = await probeEncoderAvailability(ENCODER_ELEMENTS);
        expect(availability).toEqual({ h264: [], h265: [], av1: [] });
    });

    it('a probe that timed out rejects the whole probe: no impl is read as missing (B-102)', async () => {
        const { GstInspectTimeoutError } =
            await vi.importActual<typeof import('./gstInspect.js')>('./gstInspect.js');
        probeMock.mockImplementation(async (name: string) => {
            if (name === 'v4l2h264enc') throw new GstInspectTimeoutError([name]);
            return name === 'x264enc';
        });
        await expect(probeEncoderAvailability(ENCODER_ELEMENTS)).rejects.toThrow(
            'gst-inspect-1.0 v4l2h264enc timed out after 30 s',
        );
    });
});

describe('applyEncoderAvailabilityToManifest', () => {
    it('narrows the codec enum and builds the encoderImpl x-enumBy map', () => {
        const manifest = {
            configSchema: {
                properties: {
                    codec: { enum: ['h264', 'h265', 'av1'] },
                    encoderImpl: { enum: ['auto', 'v4l2', 'va', 'software'] },
                },
            },
        };
        applyEncoderAvailabilityToManifest(manifest, {
            h264: ['v4l2', 'software'],
            h265: ['va'],
            av1: [],
        });
        expect(manifest.configSchema.properties.codec.enum).toEqual(['h264', 'h265']);
        expect((manifest.configSchema.properties.encoderImpl as any)['x-enumBy']).toEqual({
            field: 'codec',
            map: {
                h264: ['auto', 'v4l2', 'software'],
                h265: ['auto', 'va'],
                av1: ['auto'],
            },
        });
    });

    it('leaves the codec enum untouched when no codec has an encoder', () => {
        const manifest = {
            configSchema: { properties: { codec: { enum: ['h264'] } } },
        };
        applyEncoderAvailabilityToManifest(manifest, { h264: [], h265: [], av1: [] });
        expect(manifest.configSchema.properties.codec.enum).toEqual(['h264']);
    });

    it('is a no-op when the schema has no properties', () => {
        const manifest = { configSchema: {} };
        expect(() =>
            applyEncoderAvailabilityToManifest(manifest, { h264: ['software'], h265: [], av1: [] }),
        ).not.toThrow();
    });

    it('keeps auto in an encoderImpl x-showWhen when auto resolves to a listed impl', () => {
        // x86 box: no v4l2, x264 installed → auto resolves to software, so the
        // software-only field stays visible under auto.
        const manifest = {
            configSchema: {
                properties: {
                    sceneCut: { 'x-showWhen': 'encoderImpl=software,auto' },
                    speedPreset: { 'x-showWhen': 'encoderImpl=software,va,auto' },
                },
            },
        };
        applyEncoderAvailabilityToManifest(manifest, {
            h264: ['va', 'software'],
            h265: ['software'],
            av1: [],
        });
        const props = manifest.configSchema.properties as any;
        expect(props.sceneCut['x-showWhen']).toBe('encoderImpl=software,auto');
        expect(props.speedPreset['x-showWhen']).toBe('encoderImpl=software,va,auto');
    });

    it('removes auto from an encoderImpl x-showWhen when auto resolves elsewhere', () => {
        // Pi: v4l2 present → auto resolves to v4l2, which ignores the software
        // knobs — auto is dropped so the fields hide under auto.
        const manifest = {
            configSchema: {
                properties: {
                    sceneCut: { 'x-showWhen': 'encoderImpl=software,auto' },
                    other: { 'x-showWhen': 'codec=h264' },
                    quality: { 'x-showWhen': 'rateControl=qvbr&encoderImpl=software,va,auto' },
                },
            },
        };
        applyEncoderAvailabilityToManifest(manifest, {
            h264: ['v4l2', 'software'],
            h265: ['v4l2'],
            av1: [],
        });
        const props = manifest.configSchema.properties as any;
        expect(props.sceneCut['x-showWhen']).toBe('encoderImpl=software');
        // non-encoderImpl rules are left alone
        expect(props.other['x-showWhen']).toBe('codec=h264');
        // only the encoderImpl clause of a compound rule changes
        expect(props.quality['x-showWhen']).toBe('rateControl=qvbr&encoderImpl=software,va');
    });

    it('leaves x-requires alone (only new UIs read it, and they resolve auto through x-autoBy)', () => {
        const rule = 'encoderImpl=va,software,auto&codec=h264,h265';
        const manifest = { configSchema: { properties: { trellis: { 'x-requires': rule } } } };
        applyEncoderAvailabilityToManifest(manifest, { h264: ['v4l2'], h265: [], av1: [] });
        expect((manifest.configSchema.properties.trellis as any)['x-requires']).toBe(rule);
    });

    it('writes x-autoBy and x-enumBy on the global and rendition encoderImpl', () => {
        const manifest = {
            configSchema: {
                properties: {
                    encoderImpl: { enum: ['auto', 'va', 'software'] },
                    renditions: {
                        type: 'array',
                        items: {
                            properties: { encoderImpl: { enum: ['auto', 'va', 'software'] } },
                        },
                    },
                },
            },
        };
        // Intel box with x264 but no x265: auto = software on H.264, va on H.265; no AV1 encoder.
        applyEncoderAvailabilityToManifest(manifest, {
            h264: ['va', 'software'],
            h265: ['va'],
            av1: [],
        });
        const autoBy = { field: 'codec', map: { h264: 'software', h265: 'va' } };
        const props = manifest.configSchema.properties as any;
        const enumBy = {
            field: 'codec',
            map: { h264: ['auto', 'va', 'software'], h265: ['auto', 'va'], av1: ['auto'] },
        };
        for (const impl of [props.encoderImpl, props.renditions.items.properties.encoderImpl]) {
            expect(impl['x-autoBy']).toEqual(autoBy);
            expect(impl['x-enumBy']).toEqual(enumBy);
        }
    });

    it('writes no x-autoBy where there is no encoderImpl', () => {
        const manifest = {
            configSchema: { properties: { renditions: { items: { properties: {} } } } },
        };
        applyEncoderAvailabilityToManifest(manifest, { h264: ['software'], h265: [], av1: [] });
        expect(manifest.configSchema.properties.renditions.items.properties).toEqual({});
    });
});
