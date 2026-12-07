/**
 * Test-only current-owner authority for the shared pilot suites.
 *
 * It admits the faux provider's two models and nothing else. It reads no credential, performs no
 * provider call and mints no admission: the pilot host requires an owner authority and this is the
 * suite's stand-in for one. Suites that need a refusal pass their own module instead.
 */
export function authorizeProviderInvocation(invocation) {
	return invocation.provider === "faux" && (invocation.model === "echo" || invocation.model === "tool");
}
