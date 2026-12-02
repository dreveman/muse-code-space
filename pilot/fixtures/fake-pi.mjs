// Deterministic Pi RPC process for HTTP contract tests. No model API calls.
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { QUESTION_TOOL, QUESTION_TITLE, questionDialogPayload } from "../pi-questions.mjs";

if (process.env.META_PI_CALLER === "agentcloud" || process.env.META_PI_AGENTCLOUD_INTERACTION ||
    process.env.META_PI_AGENTCLOUD_SESSION_TOOLS || process.env.META_PI_AGENTCLOUD_RESUME || process.env.AGENT_SESSION_ID) {
  throw new Error("Parent Agentcloud configuration leaked into a Pi worker");
}

const richQuestions = [
  { id: "color", question: "Which color?", options: [{ label: "Blue", description: "Cool palette", preview: { format: "text", content: "#0000ff" } }, { label: "Green" }] },
  { id: "checks", question: "Which checks?", selection: { mode: "multiple", minSelections: 2, maxSelections: 2 }, options: [{ label: "Unit" }, { label: "Browser" }, { label: "Types" }] },
  { id: "notes", question: "Any notes?" },
];

const value = (flag) => process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : null;
const vm = Boolean(process.env.FAKE_PI_VM_MARKER);
if (vm && (!value("--agent-dir") || !process.argv.includes("--no-extensions"))) throw new Error("Missing managed Pi profile");
if (vm) writeFileSync(process.env.FAKE_PI_VM_MARKER, "started");
const models = vm ? [
  { provider: "vm-approved", id: "ready-model", name: "Approved", api: "openai-responses", baseUrl: "https://approved.invalid/v1" },
  { provider: "vm-approved", id: "wrong-host", name: "Wrong host", api: "openai-responses", baseUrl: "https://wrong.invalid/v1" },
  { provider: "vm-other", id: "unlisted-model", name: "Unlisted", api: "openai-responses", baseUrl: "https://approved.invalid/v1" },
] : [
  { provider: "provider-one", id: "shared/name", name: "One" },
  { provider: "provider-two", id: "shared/name", name: "Two" },
];
const dir = value("--session-dir");
const file = dir && join(dir, "fake.json");
let model = models.find((m) => `${m.provider}/${m.id}` === value("--model")) ?? models[1], name, history = [];
let finishTurn;
try { history = JSON.parse(readFileSync(file, "utf8")); } catch {}
const send = (record) => process.stdout.write(JSON.stringify(record) + "\n");

for await (const line of createInterface({ input: process.stdin })) {
  const { id, type, ...args } = JSON.parse(line);
  const ok = (data) => send({ type: "response", id, command: type, success: true, data });
  const fail = (error) => send({ type: "response", id, command: type, success: false, error });
  if (type === "get_state") ok({ model, sessionName: name });
  else if (type === "get_available_models") ok({ models });
  else if (type === "get_available_thinking_levels") ok({ levels: model === models[1] ? ["off"] : ["off", "low"] });
  else if (type === "set_thinking_level") {
    if (args.level !== "off" && (model === models[1] || args.level !== "low")) fail("unsupported thinking level");
    else ok();
  } else if (type === "set_session_name") { name = args.name; ok(); }
  else if (type === "set_model") {
    const next = models.find((m) => m.provider === args.provider && m.id === args.modelId);
    if (next) { model = next; ok(next); } else fail("Model not found");
  } else if (type === "prompt") {
    ok({ disposition: "started" });
    const previous = history.at(-1);
    const { message } = args;
    history.push(message);
    if (file) writeFileSync(file, JSON.stringify(history));
    send({ type: "agent_start" });
    send({ type: "message_end", message: { role: "user", content: message } });
    finishTurn = () => {
      const text = message === "recall" ? previous : `${model.provider}: ${message}\u2028done`;
      send({ type: "message_start", message: { role: "assistant" } });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } });
      if (message === "use tools") {
        send({ type: "tool_execution_start", toolCallId: "call", toolName: "read", args: { path: "sample.txt" } });
        send({ type: "tool_execution_end", toolCallId: "call", toolName: "read", result: { content: [{ type: "text", text: "a".repeat(5000) }] } });
      }
      send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
      send({ type: "agent_end", willRetry: false });
      send({ type: "agent_settled", aborted: false });
      finishTurn = undefined;
    };
    if (message === "ask") send({ type: "extension_ui_request", id: "question-1", method: "confirm", title: "Proceed?" });
    else if (message === "ask rich") {
      send({ type: "tool_execution_start", toolCallId: "rich-tool", toolName: QUESTION_TOOL, args: { questions: richQuestions } });
      send({ type: "extension_ui_request", id: "rich-dialog", method: "input", title: QUESTION_TITLE, placeholder: questionDialogPayload("rich-tool", richQuestions) });
    } else if (message === "ask mixed form") {
      const toolName = "mcp__code_space__AskUserRichForm";
      const form = { title: "Mixed form", questions: [
        { id: "note", question: "Describe it", kind: "text" },
        { id: "file", question: "Attach a file", kind: "file" },
        { id: "draw", question: "Draw a sketch", kind: "embed", required: false, embed: { type: "scratchpad", background: "grid" } },
      ] };
      const finish = finishTurn;
      send({ type: "tool_execution_start", toolCallId: "mixed-tool", toolName, args: form });
      void fetch(process.env.CODE_SPACE_COMPANION_MCP_URL, { method: "POST", body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "AskUserRichForm", arguments: form },
      }) }).then((response) => response.json()).then(({ result }) => {
        if (finishTurn !== finish) return;
        send({ type: "tool_execution_end", toolCallId: "mixed-tool", toolName, result, isError: Boolean(result?.isError) });
        finish();
      }).catch(() => process.exit(5));
    } else if (message === "crash") process.exit(9);
    else if (message !== "hold") finishTurn();
  } else if (type === "abort") {
    ok();
    if (finishTurn) { finishTurn = undefined; send({ type: "agent_settled", aborted: true }); }
  } else if (type === "extension_ui_response") {
    if (id === "question-1" && args.confirmed === true) finishTurn?.();
    if (id === "rich-dialog" && finishTurn) {
      const answers = args.cancelled ? [] : JSON.parse(args.value);
      const result = { answered: !args.cancelled, answers };
      send({ type: "tool_execution_end", toolCallId: "rich-tool", toolName: QUESTION_TOOL, result: { content: [{ type: "text", text: JSON.stringify(result) }], details: result } });
      finishTurn();
    }
  } else if (type === "compact") ok();
  else fail(`Unexpected command ${type}`);
}
