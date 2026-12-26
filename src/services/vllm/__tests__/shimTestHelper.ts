import { EventEmitter } from "node:events";

/** Shared Express Response double for vllm-shim unit tests. */
export function shimResponse() {
  return Object.assign(new EventEmitter(), {
    statusCode: 200,
    headersSent: false,
    output: "",
    headers: {} as Record<string, string>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    setHeader(key: string, value: string) {
      this.headers[key] = value;
      return this;
    },
    flushHeaders() {
      this.headersSent = true;
    },
    write(value: unknown) {
      this.output += typeof value === "string" ? value : Buffer.from(value as Uint8Array).toString();
    },
    end(value?: unknown) {
      if (value) this.write(value);
      return this;
    },
    json(value: unknown) {
      this.output = JSON.stringify(value);
      return this;
    },
  });
}
