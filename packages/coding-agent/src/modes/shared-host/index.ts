/**
 * The merged shared-host modules, behind the package export `./shared-host`.
 *
 * `SharedSessionHost` and `SessionLru` own the sessions; `SharedSocketServer`, `RemoteTerminal` and
 * `presentSharedSession` are the pane transport; `startPilotHost` composes them into the process that
 * `pi shared-host` starts. The older `src/shared-host.ts` (the managed writer transfer of the 1.7.x
 * line) is a different module and is not exported here.
 */

export type {
	SharedAttachment,
	SharedAttachOptions,
	SharedClientContext,
	SharedClientCredentials,
	SharedClientRegistration,
	SharedSessionHostOptions,
} from "../../core/shared-session-host.ts";
export { SharedSessionHost } from "../../core/shared-session-host.ts";
export type { SessionLruLoad, SessionLruOptions, SessionLruRecord } from "../../core/shared-session-lru.ts";
export { SessionLru } from "../../core/shared-session-lru.ts";
export type { PilotExtensionSet, PilotHost, PilotHostOptions, PilotPlanDependencies } from "./pilot-host.ts";
export { parseOpenRequest, startPilotHost } from "./pilot-host.ts";
export type {
	PilotCredentials,
	PilotOpenerOptions,
	PilotOpenRequest,
	PilotSeat,
	PilotSessionPlan,
} from "./pilot-opener.ts";
export { PilotOpener } from "./pilot-opener.ts";
export type { SharedPresentation } from "./presentation.ts";
export { presentSharedSession, RemoteTerminal } from "./presentation.ts";
export type { SharedSocketServerOptions } from "./socket-server.ts";
export { SharedSocketServer } from "./socket-server.ts";
