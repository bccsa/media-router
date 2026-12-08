export { Engine } from './Engine.js';
export type { EngineConfig } from './Engine.js';
export { PluginLoader } from './plugins/PluginLoader.js';
export type {
    PluginModule,
    PipelineDescription,
    BusReport,
    PadLinkRule,
    RistRunnerConfig,
    TsProbeRunnerConfig,
    CatchUpConfig,
    RunnerHook,
    EngineServices,
    ModuleServices,
    DynamicPort,
    LiveInputBranch,
    TimingSink,
    TimingInputRef,
} from './plugins/PluginModule.js';
export { DeviceProviderRegistry } from './system/DeviceProviderRegistry.js';
export type { DeviceProvider } from './system/DeviceProviderRegistry.js';
export { registerPipeWireDeviceProvider } from './system/pipeWireDeviceProvider.js';
export type { PipeWireDeviceProviderOptions } from './system/pipeWireDeviceProvider.js';
export {
    registerNetworkInterfaceDeviceProvider,
    listNetworkInterfaces,
    interfaceAddress,
    NETWORK_INTERFACE_DEVICE_TYPE,
} from './system/networkInterfaceProvider.js';
export { listV4l2Devices, cachedV4l2Devices, parseFormats } from './system/v4l2Devices.js';
export {
    registerV4l2DeviceProvider,
    acquireV4l2Demand,
    releaseV4l2Demand,
    suspendV4l2Enumeration,
    listV4l2DevicesOnDemand,
    V4L2_DEVICE_TYPE,
    V4L2_IDLE_ENUMERATE_MS,
} from './system/v4l2DeviceProvider.js';
export {
    kernelLogSignalEvent,
    kernelLogWatchMode,
    kmsgMessageText,
    matchKernelLogSignal,
    offKernelLogSignal,
    onKernelLogSignal,
    resetKernelLogWatch,
    startKernelLogWatch,
    stopKernelLogWatch,
    DMESG_POLL_INTERVAL_MS,
    KERNEL_LOG_SIGNALS,
    KMSG_POLL_INTERVAL_MS,
} from './system/kernelLogWatch.js';
export type {
    KernelLogSignalId,
    KernelLogSignalEvent,
    KernelLogSignalHandler,
    KernelLogSource,
    KernelLogWatchOptions,
} from './system/kernelLogWatch.js';
export {
    connectorHasEdid,
    firstConnectedDisplay,
    listDrmConnectors,
    pickActiveDisplay,
    resolveConnectorId,
    resolveConnectorMode,
} from './system/drmConnectors.js';
export type { ConnectorMode } from './system/drmConnectors.js';
export type { ActiveDisplayChoice } from './system/drmConnectors.js';
export {
    probeGstElement,
    gstInspectMaxChannels,
    gstElementSupportsCaps,
    gstElementEnumHasValue,
    findLadspaElement,
    GstInspectTimeoutError,
    isGstInspectTimeout,
} from './plugins/gstInspect.js';
export {
    ENCODER_ELEMENTS,
    SPEED_PRESETS,
    H264_PROFILES,
    RATE_CONTROLS,
    QVBR_QUALITY_DEFAULT,
    readQvbrQuality,
    effectiveRateControl,
    isQualityMode,
    resolveImpl,
    buildEncoderBranch,
    buildV4l2ExtraControls,
} from './plugins/encoderElements.js';
export type {
    CodecId,
    ImplId,
    RateControl,
    EffectiveRateControl,
    SpeedPreset,
    H264Profile,
    EncoderBranchOptions,
} from './plugins/encoderElements.js';
export {
    probeEncoderAvailability,
    applyEncoderAvailabilityToManifest,
} from './plugins/encoderManifest.js';
export { ProbedEncoders } from './plugins/probedEncoders.js';
export type {
    HwScalerAvailability,
    ProbeEncodersOptions,
    VaQvbrAvailability,
    VaIcqAvailability,
} from './plugins/probedEncoders.js';
export { readClampedNumber, readEnum } from './plugins/configNumber.js';
export {
    QUALITY_AUTO,
    readQualitySetting,
    autoQuality,
    resolveQuality,
} from './plugins/encoderQuality.js';
export {
    TRELLIS_CHOICES,
    PSY_TUNES,
    LOOKAHEADS,
    UNTUNED,
    VBR_TUNING_DEFAULTS,
    readVbrTuning,
    appliedTuning,
    appliedQuality,
    encoderAsRun,
    tuningTags,
} from './plugins/encoderTuning.js';
export type { VbrTuning, TrellisChoice, PsyTune, EncoderAsRun } from './plugins/encoderTuning.js';
export { buildEncodeLeaf, buildScaleStage } from './plugins/encoderLeaf.js';
export { parseResolution } from './plugins/videoGeometry.js';
export { ensureWaylandEnv } from './system/waylandEnv.js';
export type { EncodeLeafOptions, ScaleStageOptions } from './plugins/encoderLeaf.js';
export { ThroughputPoller } from './plugins/ThroughputPoller.js';
export type { ThroughputSample, ThroughputPollerOptions } from './plugins/ThroughputPoller.js';
export {
    buildBusSrc,
    buildBusDemux,
    buildTsUdpInput,
    buildBusSink,
    busSocketPath,
    busSrcTapName,
    busTeeName,
    busEdgeSocketPath,
    busIngestSocketPath,
    BUS_TS_CAPS,
    BUS_WATCHDOG_PREFIX,
    quoteGstString,
    shortHash,
    latInName,
    latOutName,
} from './plugins/busHelpers.js';
export type { BusSrcOpts, BusDemuxOpts, TsUdpInputOpts } from './plugins/busHelpers.js';
export {
    buildLatenessTap,
    withLatenessTap,
    latenessTapAvailable,
    LATENESS_EVENT,
    LAT_IN_PREFIX,
} from './plugins/latenessTap.js';
export type { OutputTapName } from './plugins/latenessTap.js';
export { busInputLabel } from './plugins/moduleTiming.js';
export { liveInputLaunchText } from './plugins/liveInputBranches.js';
export type { AlignerInputRef, AlignerWatchRef } from './plugins/alignerWatches.js';
export type { DemuxInputRef } from './plugins/demuxWatches.js';
// Ingest timing (house-clock plan WI-P1-9): restamp/ASRC fragments, live O, trims, cooldown, card;
// the ASRC's decode and device modes (WI-P3-5); Timing Mode, τ and L (WI-P5-11).
export {
    INGEST_OFFSET_KEY,
    PID_TRIMS_KEY,
    SMOOTHING_COOLDOWN_KEY,
    TIMING_MODE_KEY,
    TRUST_TOLERANCE_KEY,
    RESTAMP_ELEMENT,
    transportLatencyValue,
    ASRC_ELEMENT,
    DECODE_BYPASS_PPM,
    buildRestamp,
    buildAsrc,
    restampBusReports,
    asrcBusReports,
    applyIngestTimingLiveUpdate,
} from './plugins/ingestTiming.js';
export type {
    RestampMode,
    RestampOptions,
    RestampControl,
    AsrcOptions,
} from './plugins/ingestTiming.js';
export {
    IngestTimingReporter,
    isIngestTimingSection,
    CLOCK_SECTION,
    CLOCK_BADGE,
    PIDS_OPTIONS,
    TRUST_SECTION,
    TRUST_BADGE,
} from './plugins/ingestTimingReporter.js';
export type {
    IngestTimingHost,
    IngestTimingReporterOptions,
} from './plugins/ingestTimingReporter.js';
export {
    buildNetUdpSrc,
    buildNetUdpSink,
    isMulticastAddr,
    NET_UDP_RCV_BUF,
} from './plugins/netUdpHelpers.js';
export type { NetUdpSrcOpts, NetUdpSinkOpts } from './plugins/netUdpHelpers.js';
// SMPTE-302M helpers are NOT here: they live in the `audio-302m-core`
// library plugin (ADR-0001), which imports the engine, not the reverse
// (ADR-0002). Import them from `@media-router/plugin-audio-302m-core`.
export {
    aes67DepayloaderElement,
    aes67PayloaderElement,
    aes67PayloadBytes,
    aes67PtimeClauses,
    aes67RawCaps,
    aes67RawFormat,
    aes67RtpCaps,
    aes67SamplesPerPacket,
    rtpTimestampOffset,
    clampChannels,
    clampPayloadType,
    clampPtime,
    AES67_DEFAULT_DSCP,
    AES67_DEFAULT_PTIME_MS,
    AES67_SAMPLE_RATE,
    AES67_SAP_GROUP,
    AES67_SAP_PORT,
} from './plugins/aes67Helpers.js';
export type { Aes67Encoding, Aes67RtpCapsOpts } from './plugins/aes67Helpers.js';
// Re-exported for plugins (per-connection channel maps on mix inputs) —
// plugin packages depend on @media-router/engine only, not shared-types.
export type { ChannelMapEntry } from '@media-router/shared-types';
// The engine's house epoch E (`services.houseClock`, house-clock design §4.2).
export type { HouseEpoch, TimeSyncState } from '@media-router/shared-types';
export type { HouseClock } from './clock/HouseClock.js';
// Its `house-clock` element property (mrtsegress, mrtsrestamp; B-220).
export {
    HOUSE_CLOCK_E_OVERRIDE_ENV,
    houseClockGstString,
    houseClockPipelineProperty,
} from './clock/houseClockProperty.js';
// The network egress's house-time writer, its reports and rows (WI-P5-10).
export {
    EGRESS_ELEMENT,
    EGRESS_EVENT,
    EGRESS_STATS,
    EgressTimingReporter,
    NET_TIME_BADGE,
    buildEgressWriter,
    egressBusReports,
    netTimeText,
} from './plugins/egressTiming.js';
export type { EgressLogLine } from './plugins/egressTiming.js';
// The `graph` status-field contract — a plugin computes its own plots and
// publishes them with `setStatusGraph`; the UI only renders.
export type {
    StatusGraph,
    StatusValue,
    GraphAxis,
    GraphMarker,
    GraphPoint,
    GraphRole,
    GraphScale,
    GraphSeries,
    GraphStroke,
} from '@media-router/shared-types';
export {
    DEFAULT_MPEGTS_ALIGNMENT,
    buildTsRechunk,
    TS_VIDEO_PID_BASE,
    TS_AUDIO_PID_BASE,
    TS_METADATA_PID,
    videoStreamPid,
    audioStreamPid,
    muxSinkPadName,
    buildBackpressureQueue,
    buildIngestQueue,
    INGEST_QUEUE_NAME,
} from './plugins/tsHelpers.js';
export {
    QUEUE_OVERRUN_EVENT,
    WATCHED_QUEUE_NAMES,
    queueFullText,
    queueOverrunText,
} from './plugins/queueOverrun.js';
export { DEVICE_STALLED_TEXT } from './plugins/asrcWatches.js';
export { DISPLAY_NOT_PRESENTING_TEXT, VIDEO_PACE_EVENT } from './plugins/videoPaceWatches.js';
export type { QueueOverrun } from './plugins/queueOverrun.js';
export { tsQueueByteCap } from './plugins/queueBounds.js';
export { capsStreamInfo } from './plugins/streamCapsInfo.js';
export type { StreamCapsInfo } from './plugins/streamCapsInfo.js';
export { formatBytes, formatBitrate, bitrateBadge, SrtStatPoller } from './plugins/srtHelpers.js';
export type { SrtDirection, SrtStatPollerHost } from './plugins/srtHelpers.js';
export { PacedTsSink, packetizeTs, TS_PACKET_BYTES } from './plugins/PacedTsSink.js';
export { PacedUnixStreamTsSink } from './plugins/PacedUnixStreamTsSink.js';
// The logs' redaction step (B-109), for a plugin that prints a launch string or URI itself.
export { REDACTED, redactSecrets } from '@media-router/shared-types';
// Re-export `Device` so plugins only need to depend on `@media-router/engine`.
export type { Device } from '@media-router/shared-types';
export {
    OUTPUT_MARGIN_MS,
    OUTPUT_QUEUE_NAME,
    OUTPUT_RING_US,
    buildOutputQueue,
} from './plugins/outputSink.js';
export { CATCH_UP_EVENT, catchUpText, readCatchUp } from './plugins/catchUp.js';
export type { CaughtUpInput } from './plugins/catchUp.js';
export { GstPluginBase } from './plugins/GstPluginBase.js';
export {
    pipewireStreamProps,
    PIPEWIRE_CYCLE_TIME_PROPS,
    PIPEWIRE_RT_STREAM_PROPS,
    PIPEWIRE_SRC_MIN_BUFFERS,
    pulsePinnedStreamProps,
    PULSE_PINNED_STREAM_PROPS,
} from './plugins/pulseStreamProps.js';
export { linkStreamPorts, portsFromDump, StreamPortLinker } from './audio/streamPortLinks.js';
export type { StreamLinkSpec, StreamLinkResult, StreamLinkDeps } from './audio/streamPortLinks.js';
export { DeviceWatchdog } from './plugins/DeviceWatchdog.js';
export type { DeviceWatchdogOptions, DeviceWatchdogPipeWire } from './plugins/DeviceWatchdog.js';
export { OwnPaModules } from './plugins/ownPaModules.js';
export {
    PIPEWIRE_CAPTURE_STALL_MS,
    PIPEWIRE_NOT_ANSWERING,
    PIPEWIRE_RESTARTED,
    START_WAITS_FOR_PIPEWIRE,
    lossWarning,
    rebuildDelayMs,
} from './plugins/pipeWireLoss.js';
export { PaCommandQueue } from './audio/PaCommandQueue.js';
export { ModuleManager } from './modules/ModuleManager.js';
export { ModuleInstance } from './modules/ModuleInstance.js';
/** What a module start does to its config (ajv defaults + bounds): plugin tests replay it. */
export { checkStartSettings } from './modules/startSettings.js';
export { MediaRouter } from './routing/MediaRouter.js';
export { ManagerConnection } from './comms/ManagerConnection.js';
export { LOCAL_PORT, LocalServer } from './comms/LocalServer.js';
export { ProfileStore } from './api/ProfileStore.js';
export { GstChildProcess } from './child-process/GstChildProcess.js';
export { ChildProcessManager } from './child-process/ChildProcessManager.js';
export { ControlIpc } from './child-process/ControlIpc.js';
export { PipeWireManager } from './audio/PipeWireManager.js';
export {
    detectDeviceFormat,
    resolveDeviceFormat,
    tryResolveDeviceFormat,
} from './audio/deviceFormat.js';
export type { DeviceFormatState, DeviceDetection } from './audio/deviceFormat.js';
export { ProcessManager } from './child-process/ProcessManager.js';
export { ManagedProcess } from './child-process/ManagedProcess.js';
export type { ManagedProcessOptions } from './child-process/ManagedProcess.js';
export {
    UnixFdFanoutController,
    NativeSinkController,
} from './child-process/UnixFdFanoutController.js';
export { probeUnixSocket } from './child-process/busSocketGate.js';
export type {
    BusAttachTarget,
    LiveInputBranchTarget,
    LiveSwapTarget,
} from './child-process/UnixFdFanoutController.js';
export {
    resolveNativeAsset,
    resolveNativeBinary,
    resolvePythonScript,
} from './child-process/nativeBinaries.js';
export type { ProcessInfo } from './child-process/ProcessManager.js';
export { probeMpegTsStream, classifyCaps, registerCodecClassifier } from './routing/MpegTsProbe.js';
export type { ProbeResult, CodecClassifier } from './routing/MpegTsProbe.js';
export { StreamTypeExecutorRegistry, makeConnLabel } from './routing/StreamTypeExecutor.js';
export type { StreamTypeExecutor } from './routing/StreamTypeExecutor.js';
export { PcmAudioExecutor } from './routing/PcmAudioExecutor.js';
export { MpegTsBusExecutor } from './routing/MpegTsBusExecutor.js';
