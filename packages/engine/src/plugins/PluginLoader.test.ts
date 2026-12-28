import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PluginLoader } from './PluginLoader.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

describe('PluginLoader', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-plugin-test-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function createPlugin(
        name: string,
        manifest: Record<string, unknown>,
        engineCode?: string,
    ): void {
        const pluginDir = path.join(tmpDir, name);
        fs.mkdirSync(pluginDir, { recursive: true });

        const pkg: any = { name: `@test/${name}`, version: '1.0.0' };
        if (manifest) pkg.mediaRouter = manifest;
        fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify(pkg));

        if (engineCode) {
            const engineDir = path.join(pluginDir, 'engine');
            fs.mkdirSync(engineDir, { recursive: true });
            fs.writeFileSync(path.join(engineDir, 'TestModule.js'), engineCode);
        }
    }

    it('returns 0 for nonexistent plugins directory', async () => {
        const loader = new PluginLoader('/nonexistent/path');
        expect(await loader.load()).toBe(0);
        expect(loader.size).toBe(0);
    });

    it('returns 0 for empty directory', async () => {
        const loader = new PluginLoader(tmpDir);
        expect(await loader.load()).toBe(0);
    });

    it('skips directories without package.json', async () => {
        fs.mkdirSync(path.join(tmpDir, 'no-pkg'));
        const loader = new PluginLoader(tmpDir);
        expect(await loader.load()).toBe(0);
    });

    it('skips packages without mediaRouter manifest', async () => {
        createPlugin('no-manifest', undefined as any);
        // Write a package.json without mediaRouter
        fs.writeFileSync(
            path.join(tmpDir, 'no-manifest', 'package.json'),
            JSON.stringify({ name: 'test', version: '1.0.0' }),
        );
        const loader = new PluginLoader(tmpDir);
        expect(await loader.load()).toBe(0);
    });

    it('skips manifests missing required fields', async () => {
        createPlugin('bad-manifest', { pluginId: 'test' }); // missing displayName and engine
        const loader = new PluginLoader(tmpDir);
        expect(await loader.load()).toBe(0);
    });

    it('loads a valid plugin manifest', async () => {
        createPlugin('good', {
            pluginId: 'test-plugin',
            displayName: 'Test Plugin',
            engine: './engine/TestModule.js',
            ports: [],
        });

        const loader = new PluginLoader(tmpDir);
        expect(await loader.load()).toBe(1);
        expect(loader.size).toBe(1);

        const plugin = loader.get('test-plugin');
        expect(plugin).toBeDefined();
        expect(plugin!.manifest.pluginId).toBe('test-plugin');
        expect(plugin!.manifest.displayName).toBe('Test Plugin');
    });

    it('loads multiple plugins', async () => {
        createPlugin('plugin-a', {
            pluginId: 'a',
            displayName: 'Plugin A',
            engine: './engine/TestModule.js',
        });
        createPlugin('plugin-b', {
            pluginId: 'b',
            displayName: 'Plugin B',
            engine: './engine/TestModule.js',
        });

        const loader = new PluginLoader(tmpDir);
        expect(await loader.load()).toBe(2);
        expect(loader.get('a')).toBeDefined();
        expect(loader.get('b')).toBeDefined();
    });

    it('returns undefined for unknown plugin', async () => {
        const loader = new PluginLoader(tmpDir);
        await loader.load();
        expect(loader.get('nonexistent')).toBeUndefined();
    });

    it('getManifests returns all loaded manifests', async () => {
        createPlugin('p1', { pluginId: 'p1', displayName: 'P1', engine: './engine/T.js' });
        createPlugin('p2', { pluginId: 'p2', displayName: 'P2', engine: './engine/T.js' });

        const loader = new PluginLoader(tmpDir);
        await loader.load();

        const manifests = loader.getManifests();
        expect(manifests).toHaveLength(2);
        expect(manifests.map((m) => m.pluginId).sort()).toEqual(['p1', 'p2']);
    });

    it('getPluginSchemas maps pluginId to this host effective configSchema (#661)', async () => {
        createPlugin('enc', {
            pluginId: 'enc',
            displayName: 'Encoder',
            engine: './engine/T.js',
            configSchema: { properties: { encoderImpl: { enum: ['auto', 'va', 'software'] } } },
        });

        const loader = new PluginLoader(tmpDir);
        await loader.load();

        expect(loader.getPluginSchemas()).toEqual({
            enc: { properties: { encoderImpl: { enum: ['auto', 'va', 'software'] } } },
        });
    });

    it('clears previous plugins on reload', async () => {
        createPlugin('first', { pluginId: 'first', displayName: 'First', engine: './engine/T.js' });

        const loader = new PluginLoader(tmpDir);
        await loader.load();
        expect(loader.size).toBe(1);

        // Remove the plugin and reload
        fs.rmSync(path.join(tmpDir, 'first'), { recursive: true });
        await loader.load();
        expect(loader.size).toBe(0);
    });

    it('defaults missing ports and configSchema', async () => {
        createPlugin('minimal', {
            pluginId: 'min',
            displayName: 'Minimal',
            engine: './engine/T.js',
            // no ports or configSchema
        });

        const loader = new PluginLoader(tmpDir);
        await loader.load();

        const plugin = loader.get('min');
        expect(plugin!.manifest.ports).toEqual([]);
        expect(plugin!.manifest.configSchema).toEqual({});
    });

    it('loads engine module class when JS file exists', async () => {
        // ESM export — import() requires ESM syntax
        const engineCode = `
            export class TestModule {
                onInit() {}
                onStart() {}
                onStop() {}
            }
        `;
        createPlugin(
            'with-class',
            {
                pluginId: 'with-class',
                displayName: 'With Class',
                engine: './engine/TestModule.js',
            },
            engineCode,
        );

        const loader = new PluginLoader(tmpDir);
        await loader.load();

        const plugin = loader.get('with-class');
        expect(plugin).toBeDefined();
        expect(plugin!.ModuleClass).toBeDefined();
        expect(typeof plugin!.ModuleClass).toBe('function');
    });

    it('skips unsupported architecture', async () => {
        createPlugin('wrong-arch', {
            pluginId: 'wrong-arch',
            displayName: 'Wrong Arch',
            engine: './engine/T.js',
            architectures: ['sparc64'], // definitely not our arch
        });

        const loader = new PluginLoader(tmpDir);
        expect(await loader.load()).toBe(0);
    });

    describe('ingest timing settings (house-clock WI-P1-9)', () => {
        const PORT = { type: 'number', default: 9000 };
        const OFFSET = {
            type: 'number',
            default: 0,
            minimum: -10000,
            maximum: 10000,
            'x-unit': 'ms',
            'x-live': true,
            title: 'Ingest Offset',
            description:
                'Moves this input on the house timeline: positive later, negative earlier. A live edit leaves a gap or drops overlap.',
        };
        const TRIMS = {
            type: 'object',
            additionalProperties: { type: 'number', minimum: -2000, maximum: 2000 },
            default: {},
            'x-widget': 'pidTrim',
            'x-optionsFrom': 'pids',
            'x-live': true,
            'x-unit': 'ms',
            title: 'Per-PID Trim',
            description:
                "Shifts one stream against the others, on top of Ingest Offset, to correct a source's fixed A/V error.",
        };
        const COOLDOWN = {
            type: 'number',
            default: 5,
            minimum: 0,
            maximum: 60,
            'x-unit': 'min',
            'x-live': true,
            title: 'Smoothing Cooldown',
            description:
                "While restamping, adds latency only when this input's stream is bursty (packets arriving in bursts, as through some relays). The input then runs at its bursts' height and comes back down no sooner than this long after the last burst, instead of skipping and re-syncing after every burst. A steady stream gets no added latency. Set it longer than the time between bursts; 0 turns smoothing off.",
        };
        const HOLD_WINDOW = {
            type: 'number',
            default: 10,
            minimum: 0,
            maximum: 120,
            'x-unit': 'min',
            'x-live': true,
            title: 'PCR Hold Window',
            description:
                'If the PCR runs ahead of the PTS again this soon after recovering, the input stays on PTS timing (held). 0 never holds.',
        };
        const HOLD_RETRY = {
            type: 'number',
            default: 30,
            minimum: 0,
            maximum: 1440,
            'x-unit': 'min',
            'x-live': true,
            title: 'PCR Hold Retry',
            description:
                'Clean time (outages excluded) before a held input goes back to the PCR; doubles if it fails again. 0 never retries.',
        };
        const manifest = (id: string, timing?: unknown) => ({
            pluginId: id,
            displayName: id,
            engine: './engine/TestModule.js',
            configSchema: { type: 'object', properties: { port: PORT } },
            ...(timing ? { timing } : {}),
        });

        it('only the manifests declaring `timing` get them; the trim only with pidTrims, the cooldown and the PCR hold only with pcrLock', async () => {
            const net = { role: 'ingest', pidTrims: true, pcrLock: true };
            createPlugin('net', manifest('net', net));
            createPlugin('cap', manifest('cap', { role: 'ingest', pidTrims: false }));
            createPlugin('trim', manifest('trim', { role: 'ingest', pidTrims: true }));
            createPlugin(
                'lock',
                manifest('lock', { role: 'ingest', pidTrims: false, pcrLock: true }),
            );
            createPlugin('out', manifest('out', { role: 'egress' }));
            createPlugin('plain', manifest('plain'));

            const loader = new PluginLoader(tmpDir);
            await loader.load();

            expect(loader.getPluginSchemas()).toEqual({
                net: {
                    type: 'object',
                    properties: {
                        port: PORT,
                        ingestOffsetMs: OFFSET,
                        pidTrimsMs: TRIMS,
                        smoothingCooldownMin: COOLDOWN,
                        pcrHoldWindowMin: HOLD_WINDOW,
                        pcrHoldRetryMin: HOLD_RETRY,
                    },
                },
                cap: { type: 'object', properties: { port: PORT, ingestOffsetMs: OFFSET } },
                trim: {
                    type: 'object',
                    properties: { port: PORT, ingestOffsetMs: OFFSET, pidTrimsMs: TRIMS },
                },
                lock: {
                    type: 'object',
                    properties: {
                        port: PORT,
                        ingestOffsetMs: OFFSET,
                        smoothingCooldownMin: COOLDOWN,
                        pcrHoldWindowMin: HOLD_WINDOW,
                        pcrHoldRetryMin: HOLD_RETRY,
                    },
                },
                out: { type: 'object', properties: { port: PORT } },
                plain: { type: 'object', properties: { port: PORT } },
            });
        });

        it('injects them before initManifest, which sees them', async () => {
            // initManifest narrows a schema per host; it must see the injected settings too.
            const engineCode = `
                export class TestModule {
                    onInit() {}
                    onStart() {}
                    static initManifest(m) {
                        m.description = Object.keys(m.configSchema.properties).join(',');
                    }
                }
            `;
            const net = { role: 'ingest', pidTrims: true, pcrLock: true };
            createPlugin('net', manifest('net', net), engineCode);

            const loader = new PluginLoader(tmpDir);
            await loader.load();

            expect(loader.get('net')!.manifest.description).toBe(
                'port,ingestOffsetMs,pidTrimsMs,smoothingCooldownMin,pcrHoldWindowMin,pcrHoldRetryMin',
            );
        });

        it('the real egress manifests gain none, the real network ingest all five (WI-P5-10, B-270)', async () => {
            const repo = path.resolve(__dirname, '../../../../plugins');
            const real = (id: string) =>
                JSON.parse(fs.readFileSync(path.join(repo, id, 'package.json'), 'utf8'))
                    .mediaRouter;
            for (const id of ['srt-output', 'rist-output', 'mpegts-ip-output', 'srt-input']) {
                createPlugin(id, { ...real(id), engine: './engine/TestModule.ts' });
            }
            const loader = new PluginLoader(tmpDir);
            await loader.load();
            const keys = (id: string) =>
                Object.keys((loader.getPluginSchemas()[id] as any).properties);
            for (const id of ['srt-output', 'rist-output', 'mpegts-ip-output']) {
                expect(real(id).timing).toEqual({ role: 'egress' });
                expect(keys(id)).not.toContain('ingestOffsetMs');
                expect(keys(id)).not.toContain('pidTrimsMs');
                expect(keys(id)).not.toContain('smoothingCooldownMin');
                expect(keys(id)).not.toContain('pcrHoldWindowMin');
                expect(keys(id)).not.toContain('pcrHoldRetryMin');
            }
            expect(keys('srt-input')).toEqual(
                expect.arrayContaining([
                    'ingestOffsetMs',
                    'pidTrimsMs',
                    'smoothingCooldownMin',
                    'pcrHoldWindowMin',
                    'pcrHoldRetryMin',
                ]),
            );
        });
    });

    describe('an initManifest cut short by a gst-inspect timeout (B-102)', () => {
        /** A probing initManifest: times out while `hang` is set, else narrows the manifest. */
        const probingCode = (fails: 'timeout' | 'error') => `
            export class TestModule {
                onInit() {}
                onStart() {}
                static async initManifest(m) {
                    const state = globalThis.__b102[m.pluginId];
                    state.runs++;
                    if (state.hang) {
                        const err = new Error('gst-inspect-1.0 x264enc timed out after 30 s');
                        if (${JSON.stringify(fails)} === 'timeout') err.name = 'GstInspectTimeoutError';
                        throw err;
                    }
                    m.description = 'probed';
                }
            }
        `;
        const plugin = (id: string) => ({
            pluginId: id,
            displayName: id,
            engine: './engine/TestModule.js',
        });
        const state = (id: string, hang: boolean) => {
            const g = globalThis as unknown as {
                __b102?: Record<string, { runs: number; hang: boolean }>;
            };
            g.__b102 ??= {};
            g.__b102[id] = { runs: 0, hang };
            return g.__b102[id];
        };

        it('runs again at settle() until it runs through; then settle() is a no-op', async () => {
            const enc = state('enc-b102', true);
            createPlugin('enc', plugin('enc-b102'), probingCode('timeout'));
            const loader = new PluginLoader(tmpDir);
            await loader.load();
            expect(enc.runs).toBe(1);
            expect(loader.get('enc-b102')!.manifest.description).toBeUndefined();

            // Still no answer: the start that waits on it fails with the timeout, and it stays due.
            await expect(loader.settle('enc-b102')).rejects.toThrow('x264enc timed out after 30 s');
            expect(enc.runs).toBe(2);

            enc.hang = false;
            await loader.settle('enc-b102');
            expect(enc.runs).toBe(3);
            expect(loader.get('enc-b102')!.manifest.description).toBe('probed');
            await loader.settle('enc-b102');
            expect(enc.runs).toBe(3);
        });

        it('one that failed any other way, and one that ran through, never run again', async () => {
            const bad = state('bad-b102', true);
            const good = state('good-b102', false);
            createPlugin('bad', plugin('bad-b102'), probingCode('error'));
            createPlugin('good', plugin('good-b102'), probingCode('timeout'));
            const loader = new PluginLoader(tmpDir);
            await loader.load();

            await loader.settle('bad-b102');
            await loader.settle('good-b102');
            await loader.settle('not-loaded');
            expect(bad.runs).toBe(1);
            expect(good.runs).toBe(1);
        });
    });
});
