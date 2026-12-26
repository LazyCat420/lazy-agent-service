import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";

const SRC_ROOT = resolve(import.meta.dirname, "..");

function walkTs(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) {
			if (name === "__tests__" || name === "node_modules") continue;
			out.push(...walkTs(full));
		} else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
			out.push(full);
		}
	}
	return out;
}

describe("Sun product invariants (no outbound prism /chat, no cloud endpoints in local vLLM router)", () => {
	test("no runtime module calls prism-service /chat endpoint", () => {
		const hits: string[] = [];
		const rx = /prism-service[^\n]*\/chat\b|PRISM_URL[^\n]*\/chat\b/i;
		for (const f of walkTs(SRC_ROOT)) {
			const txt = readFileSync(f, "utf8");
			if (rx.test(txt)) hits.push(f);
		}
		expect(hits).toEqual([]);
	});

	test("local vLLM router modules never reference cloud LLM API domains", () => {
		const hits: string[] = [];
		const cloudRx = /\b(?:api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com)\b/i;
		for (const f of walkTs(SRC_ROOT)) {
			if (!/(?:vllm|local|trading)/i.test(f)) continue;
			const txt = readFileSync(f, "utf8");
			if (cloudRx.test(txt)) hits.push(f);
		}
		expect(hits).toEqual([]);
	});
});
