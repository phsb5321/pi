/**
 * Test-only owner preload for the shared pilot suites.
 *
 * `pi shared-host --authority <this file>` preloads it, so the host never loads an authority module
 * itself. It assigns every seat the faux provider's `echo` model and admits only the faux provider's
 * two models. It reads no credential, performs no provider call and mints no admission: it is the
 * suite's stand-in for an owner. The real launcher/gateway binding is that owner's own prerequisite.
 */
import { configurePilotHostAuthority } from "../../../dist/modes/shared-host/pilot-host.js";

configurePilotHostAuthority(() => ({
	provider: "faux",
	model: "echo",
	authorize: (invocation) =>
		invocation.provider === "faux" && (invocation.model === "echo" || invocation.model === "tool"),
}));
