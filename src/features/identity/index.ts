export type { EnsureSessionResult, IdentityAction, IdentityCredential, IdentityFailure, IdentityPrompt, IdentitySnapshot, IdentityState, IdentitySurface } from './contracts.ts'
export { authFailureMessage, identityDescriptions, loginRequirementMessage } from './copy.ts'
export type { GateAction, GateOperation, GateOutcome, IdentityGate } from './gate.ts'
export { actionRequiresAuth, createIdentityGate, declareAction } from './gate.ts'
