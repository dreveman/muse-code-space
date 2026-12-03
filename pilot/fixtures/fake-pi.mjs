// Deterministic Pi RPC process for HTTP contract tests. No model API calls.
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { QUESTION_TOOL, QUESTION_TITLE, questionDialogPayload } from "../pi-questions.mjs";

if (process.env.BUN_BE_BUN) {
  throw new Error("BUN_BE_BUN leaked into a Pi worker");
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
if (dir && value("--tools") !== "+codemode") throw new Error("Companion session must enable codemode by default");
if (vm && dir && !process.argv.includes("builtin:codemode")) throw new Error("VM companion missing builtin:codemode");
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
      if (message === "run codemode") {
        const cmId = "cm-1";
        const script = "const a = await tools.read({ path: 'a.txt' });\nawait tools.write({ path: 'out.txt', content: 'hi\\n' });\nreturn 'classified';";
        send({ type: "tool_execution_start", toolCallId: cmId, toolName: "codemode", args: { code: script } });
        send({ type: "tool_execution_start", toolCallId: `${cmId}/1`, toolName: "read", args: { path: "a.txt" }, parentToolCallId: cmId });
        send({ type: "tool_execution_end", toolCallId: `${cmId}/1`, toolName: "read", parentToolCallId: cmId, isError: false,
          result: { content: [{ type: "text", text: "alpha\n" }], structuredContent: "alpha\n" } });
        send({ type: "tool_execution_start", toolCallId: `${cmId}/2`, toolName: "write", args: { path: "out.txt", content: "hi\n" }, parentToolCallId: cmId });
        send({ type: "tool_execution_end", toolCallId: `${cmId}/2`, toolName: "write", parentToolCallId: cmId, isError: false,
          result: { content: [{ type: "text", text: "Successfully wrote to out.txt" }] } });
        const calls = [
          { id: `${cmId}/1`, name: "read", args: JSON.stringify({ path: "a.txt" }), status: "ok", durationMs: 12 },
          { id: `${cmId}/2`, name: "write", args: JSON.stringify({ path: "out.txt", content: "hi\n" }), status: "ok", durationMs: 9 },
          { id: `${cmId}/models.classify/1`, name: "models.classify", args: "openai/gpt-6-luna", status: "ok", durationMs: 420, cost: 0.000017 },
          { id: `${cmId}/models.classify/2`, name: "models.classify", args: "typesafe/jev-latest", status: "error", durationMs: 45, error: "403 forbidden" },
        ];
        send({ type: "tool_execution_update", toolCallId: cmId, toolName: "codemode", args: { code: script },
          partialResult: { content: [], details: { calls: calls.slice(0, 3) } } });
        send({ type: "tool_execution_end", toolCallId: cmId, toolName: "codemode", isError: false,
          result: {
            content: [{ type: "text", text: "Script completed\nWall time 0.5 seconds\nOutput:\nclassified" }],
            details: { calls },
            usage: { input: 170, output: 0, totalTokens: 170, cost: { total: 0.000017 } },
          } });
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
