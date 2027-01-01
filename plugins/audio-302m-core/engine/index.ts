/**
 * Public surface of the SMPTE-302M library plugin.
 *
 * Consumers import the package, never a deep path:
 * `import { buildAudioMixInput } from '@media-router/plugin-audio-302m-core'`.
 * Dependency direction is plugin → engine (ADR-0002): everything here builds
 * on `@media-router/engine`, and nothing in `packages/engine` imports it back.
 */
export {
    alignedMixer,
    buildAudioMixInput,
    buildLiveMixInput,
    build302mEncodeBranch,
    build302mMixBranch,
    liveAsrcName,
    liveDemuxName,
    liveInputBranchFor,
    liveMixInputBranch,
    alignWatchName,
    mixInputBranchName,
    mixInputDemuxes,
    normalize302mChannels,
    probe302mSupport,
} from './audio302mHelpers.js';
export type {
    AlignedMixerOpts,
    AudioMixSource,
    AudioMixInputOpts,
    Audio302mEncodeOpts,
} from './audio302mHelpers.js';
export { mixMatrixClause } from './channelMapMatrix.js';
export { default302mChannelMap } from './defaultChannelMap.js';
export {
    DEFAULT_LAYOUT_MASK,
    POSITIONED_302M_MASK,
    channelRange,
    positionedChannelsClause,
} from './channelLayout.js';
export { DEFAULT_302M_BIT_DEPTH, s302mFormatFor, type S302mFormat } from './pcmBitDepth.js';
