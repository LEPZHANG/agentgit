import type { HarnessAdapter, HarnessAdapterOptions, HarnessName } from "./harness.ts";
import { KimiHarnessAdapter } from "./kimi-adapter.ts";
import { PiHarnessAdapter } from "./pi-adapter.ts";

export function harnessAdapter(name: HarnessName, options: HarnessAdapterOptions = {}): HarnessAdapter {
	switch (name) {
		case "pi":
			return new PiHarnessAdapter(options);
		case "kimi-code":
			return new KimiHarnessAdapter(options);
	}
}

export function harnessName(value: string): HarnessName {
	if (value !== "pi" && value !== "kimi-code") throw new Error(`Unsupported Harness: ${value}`);
	return value;
}
