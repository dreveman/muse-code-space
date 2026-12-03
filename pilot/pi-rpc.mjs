import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

export const piModelId = (model) => model?.provider && model?.id ? `${model.provider}/${model.id}` : null;
export const piText = (content) => typeof content === "string" ? content :
  (Array.isArray(content) ? content.filter((block) => block.type === "text").map((block) => block.text).join("\n") : "");

// Pi sends JSONL over stdout. Only LF delimits records; a provider may emit
// U+2028 and U+2029 in a JSON string, and UTF-8 can span pipe chunks.
export class PiRpc {
  constructor({ bin, args, cwd, env, onEvent = () => {}, onExit = () => {}, onWire = () => {} }) {
    this.pending = new Map();
    this.onWire = onWire;
    this.child = spawn(bin, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.exited = new Promise((resolve) => { this.resolveExit = resolve; });
    const finish = (error) => {
      if (this.error) return;
      this.error = error;
      for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(error); }
      this.pending.clear();
      this.resolveExit();
      onExit(error);
    };
    this.child.on("error", finish);
    this.child.once("close", (code, signal) => finish(new Error(`Companion process exited (${signal ?? code})`)));
    this.child.stdin.on("error", () => {}); // individual writes also receive the error
    let stderr = "";
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    this.diagnostics = () => stderr;
    let buffer = "";
    const decoder = new StringDecoder("utf8");
    this.child.stdout.on("data", (chunk) => {
      buffer += decoder.write(chunk);
      let lf;
      while ((lf = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, lf);
        buffer = buffer.slice(lf + 1);
        if (!line.trim()) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        if (!record || typeof record.type !== "string") continue;
        onWire({ dir: "←", method: record.command ?? record.type });
        if (record.type !== "response") {
          onEvent(record);
          continue;
        }
        const pending = this.pending.get(record.id);
        if (!pending) continue;
        this.pending.delete(record.id);
        clearTimeout(pending.timer);
        if (record.success) pending.resolve(record.data);
        else pending.reject(Object.assign(new Error(record.error || `Command ${record.command} was rejected`), { code: "pi_command_rejected" }));
      }
      if (buffer.length > 64 * 1024 * 1024) this.child.kill("SIGKILL");
    });
  }

  send(record, callback = () => {}) {
    this.onWire({ dir: "→", method: record.type });
    this.child.stdin.write(JSON.stringify(record) + "\n", callback);
  }

  command(type, args = {}, timeoutMs = 30000) {
    if (this.error) return Promise.reject(this.error);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const fail = (error) => {
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error(`Companion request (${type}) timed out`)), timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ ...args, id, type }, (error) => { if (error) fail(error); });
    });
  }

  async close() {
    if (this.error) return;
    this.child.stdin.end();
    const kill = setTimeout(() => this.child.kill("SIGKILL"), 2500);
    try { await this.exited; } finally { clearTimeout(kill); }
  }
}

const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export function supportedThinking(requested, available) {
  const level = ({ none: "off", ultra: "max" })[requested] ?? requested;
  const rank = THINKING.indexOf(level);
  if (rank < 0 || !Array.isArray(available)) return undefined;
  return [...THINKING.slice(0, rank + 1)].reverse().find((candidate) => available.includes(candidate)) ?? available[0];
}
