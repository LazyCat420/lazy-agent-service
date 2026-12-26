import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, test } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SRC_ROOT = resolve(import.meta.dirname, "..");

const CLOUD_HOST_RE = /\b(?:api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|api\.groq\.com|openrouter\.ai|api\.together\.xyz|api\.fireworks\.ai|api\.mistral\.ai|api\.deepseek\.com|api\.x\.ai|api\.cohere\.ai|api\.perplexity\.ai)\b/i;
const JS_TOKEN_RE = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g;

const ROUTER_REL_PREFIXES = [
	"src/providers/",
	"src/core/chat/",
	"src/services/local-provider/",
];
const ROUTER_REL_EXACT = new Set([
	"src/providers/instance-registry.ts",
	"src/services/local-provider/index.ts",
	"src/utils/openai-compat.ts",
]);
const ROUTER_REL_RE = /(?:^|\/)(?:vllm|local|trading|instance-registry|openai-compat)[^/]*\.ts$/i;

function stripJsComments(src: string): string {
	return src.replace(JS_TOKEN_RE, (m, comment) => (comment ? "" : m));
}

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

function hasOutboundPrismChat(src: string): boolean {
	const cleaned = stripJsComments(src);
	if (/https?:\/\/(?:localhost|127\.0\.0\.1):7777\/chat\b/i.test(cleaned)) return true;
	if (/prism-service[^\n]*\/chat\b|PRISM_URL[^\n]*\/chat\b/i.test(cleaned)) return true;
	// Track variables assigned from PRISM_URL / :7777 and check if passed to any HTTP call with `/chat`
	const prismVars = new Set<string>();
	for (const m of cleaned.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=[^;\n]*(?:PRISM_URL|REAL_PRISM_URL|prism-service|:7777)/gi)) {
		prismVars.add(m[1]);
	}
	for (const v of prismVars) {
		const callRe = new RegExp(`(?:fetch\\w*|axios\\.\\w+|request)\\s*\\([^)]*\\b${v}\\b[^)]*['"\`/]chat(?:\\b|['"\`?])`, "i");
		if (callRe.test(cleaned)) return true;
	}
	return false;
}

function hasCloudEndpoint(src: string): boolean {
	return CLOUD_HOST_RE.test(stripJsComments(src));
}

function isLocalRouterModule(rel: string): boolean {
	const norm = rel.replace(/\\/g, "/");
	return ROUTER_REL_EXACT.has(norm) || ROUTER_REL_PREFIXES.some((p) => norm.startsWith(p)) || ROUTER_REL_RE.test(norm);
}

describe("Sun product invariants (no outbound prism /chat, no cloud endpoints in local vLLM router)", () => {
	test("no runtime module calls prism-service /chat endpoint", () => {
		const hits: string[] = [];
		for (const f of walkTs(SRC_ROOT)) {
			const txt = readFileSync(f, "utf8");
			if (hasOutboundPrismChat(txt)) hits.push(relative(REPO_ROOT, f));
		}
		expect(hits).toEqual([]);
	});

	test("local vLLM router, provider registry, and HTTP dispatch modules never reference cloud LLM API domains", () => {
		const hits: string[] = [];
		const checked: string[] = [];
		for (const f of walkTs(SRC_ROOT)) {
			const rel = relative(REPO_ROOT, f).replace(/\\/g, "/");
			if (!isLocalRouterModule(rel)) continue;
			checked.push(rel);
			const txt = readFileSync(f, "utf8");
			if (hasCloudEndpoint(txt)) hits.push(rel);
		}
		expect(checked.length).toBeGreaterThan(0);
		expect(checked).toContain("src/providers/instance-registry.ts");
		expect(checked).toContain("src/services/local-provider/index.ts");
		expect(checked).toContain("src/utils/openai-compat.ts");
		expect(hits).toEqual([]);
	});

	test("negative controls catch wrapped Prism /chat helpers, DeepSeek/Groq cloud fallbacks, and unrelated calls", () => {
		expect(hasOutboundPrismChat('const base = process.env.PRISM_URL;\nfetch(base + "/chat");')).toBe(true);
		expect(hasOutboundPrismChat('const base = process.env.PRISM_URL;\nfetchOpenAICompat(base + "/chat", payload);')).toBe(true);
		expect(hasOutboundPrismChat('fetch("http://localhost:7777/chat");')).toBe(true);
		expect(hasOutboundPrismChat('const base = process.env.PRISM_URL;\nfetch(base + "/health");\nfetch(local + "/v1/chat/completions");')).toBe(false);
		expect(hasOutboundPrismChat("// prism-service /chat was retired\nexport const ok = true;")).toBe(false);
		expect(hasCloudEndpoint('const fallback = "https://api.groq.com/openai/v1";')).toBe(true);
		expect(hasCloudEndpoint('const fallback = "https://api.deepseek.com";')).toBe(true);
		expect(hasCloudEndpoint("// never use https://api.groq.com/openai/v1\nconst local = 'http://10.0.0.141:8001/v1';")).toBe(false);
	});
});
