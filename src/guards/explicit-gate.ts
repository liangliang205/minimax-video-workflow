import { WorkflowError } from '../storage/fs-store.js';

/**
 * Hard gate for VSR (hard-subtitle removal) and ComfyUI 2K upscale. Both are
 * OFF by default, require an explicit `mvw_human_decide` request and are NEVER
 * bypassed by Safe Auto-Approve.
 */
export function requireExplicit(allowed: boolean): void {
  if (allowed !== true) {
    throw new WorkflowError('EXPLICIT_USER_REQUEST_REQUIRED', 'This operation needs an explicit human request (request_vsr / request_upscale); auto-approve never unlocks it');
  }
}

export interface ExplicitRequests {
  vsrShots: string[];
  upscale2k: boolean;
  interpolateShots: string[];
  interpolateMaster: boolean;
}

/** Convenience wrapper for engine call sites. */
export function requireExplicitOperation(requests: ExplicitRequests | undefined, operation:
  { type: 'vsr'; shotId: string } | { type: 'upscale' } | { type: 'interpolate'; shotId: string } | { type: 'interpolate_master' }): void {
  const safe: ExplicitRequests = requests ?? { vsrShots: [], upscale2k: false, interpolateShots: [], interpolateMaster: false };
  const allowed = operation.type === 'upscale' ? safe.upscale2k
    : operation.type === 'interpolate_master' ? safe.interpolateMaster
    : operation.type === 'interpolate' ? safe.interpolateShots.includes(operation.shotId)
    : safe.vsrShots.includes(operation.shotId);
  if (!allowed) {
    throw new WorkflowError('EXPLICIT_USER_REQUEST_REQUIRED',
      operation.type === 'upscale' ? 'ComfyUI 2K upscale'
        : operation.type === 'interpolate_master' ? 'ComfyUI frame interpolation for the master'
        : operation.type === 'interpolate' ? `ComfyUI frame interpolation for shot ${operation.shotId}`
        : `VSR for shot ${operation.shotId}`);
  }
}
