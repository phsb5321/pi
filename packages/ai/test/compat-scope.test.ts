import { expect, it } from "vitest";
import {
	createApiProviderScope,
	getApiProvider,
	registerApiProvider,
	unregisterApiProviders,
	withReloadedApiProviders,
} from "../src/compat.ts";

it("rejects delayed writes from the retired generation without changing B or the process registry", async () => {
	const a = createApiProviderScope();
	const b = createApiProviderScope();
	const gate = Promise.withResolvers<void>();
	const unused = () => {
		throw new Error("Never invoked");
	};
	const transport = { api: "scope:marker", stream: unused, streamSimple: unused };
	const other = b.run(() => {
		registerApiProvider(transport, "same-source");
		return getApiProvider(transport.api);
	});
	const old = a.run(async () => {
		registerApiProvider(transport, "same-source");
		await gate.promise;
		expect(() => registerApiProvider(transport, "same-source")).toThrow("Retired");
		expect(() => getApiProvider(transport.api)).toThrow("Retired");
		expect(() => unregisterApiProviders("same-source")).toThrow("Retired");
	});
	await a.run(() =>
		withReloadedApiProviders(async () => {
			expect(getApiProvider(transport.api)).toBeUndefined();
			gate.resolve();
			await old;
			expect(b.run(() => getApiProvider(transport.api))).toBe(other);
			expect(getApiProvider(transport.api)).toBeUndefined();
		}),
	);
	expect(other).toBeDefined();
	expect(getApiProvider(transport.api)).toBeUndefined();
});
