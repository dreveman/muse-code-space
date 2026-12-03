// Loaded explicitly by the pilot. Pi's normal provider configuration remains
// active, but a companion never starts the Code Space assistant/server again.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "@sinclair/typebox";
import {
  QUESTION_TITLE, QUESTION_TOOL, normalizeQuestions, normalizeQuestionAnswers,
  questionDialogPayload, questionParameters,
} from "./pi-questions.mjs";

export default function codeSpaceCompanion(pi: ExtensionAPI) {
  const url = process.env.CODE_SPACE_COMPANION_MCP_URL;
  if (!url) return;
  delete process.env.CODE_SPACE_COMPANION_MCP_URL;
  // The upstream rich form can wait up to an hour for the user's reply.
  pi.registerMcpServer("code-space", { url, exposure: "direct", timeout: 3605 });

  // Register during extension load so optional standalone question packages
  // that check for a host-owned provider at session_start can stand down.
  pi.registerTool({
    name: QUESTION_TOOL,
    label: "Ask User",
    description: "Ask the user for a decision before proceeding. Ask one or several questions in a single call. Offer labeled choices with optional descriptions and previews, and use multiSelect or selection bounds for multiple choices. Omit options for free text. The user can always supply an alternative answer or skip. Answers are keyed by questionId; if skipped, do not assume consent.",
    parameters: questionParameters as unknown as TSchema,
    executionMode: "sequential",
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      if (ctx.mode !== "rpc") throw new Error("Code Space questions require an RPC companion session");
      const questions = normalizeQuestions(params.questions);
      const timeout = params.timeoutMs;
      if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1000 || timeout > 3600000)) {
        throw new Error("Question timeout must be between 1 second and 1 hour");
      }
      const reply = await ctx.ui.input(QUESTION_TITLE, questionDialogPayload(toolCallId, questions),
        { signal, ...(timeout === undefined ? {} : { timeout }) });
      const details = reply === undefined ? { answered: false, answers: [] }
        : { answered: true, answers: normalizeQuestionAnswers(questions, JSON.parse(reply)) };
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });

  // Each tool call is a complete, durable plan snapshot in the Pi and web
  // transcripts. Don't keep a second mutable todo store in the pilot.
  pi.registerTool({
    name: "write_todos",
    label: "Update plan",
    description: "Update the visible task checklist. Submit the full list every time; keep completed items and mark the active item in_progress. Use this for work with several steps, not for a single quick action.",
    parameters: {
      type: "object", required: ["todos"], additionalProperties: false,
      properties: { todos: { type: "array", minItems: 1, maxItems: 100, items: {
        type: "object", required: ["text", "status"], additionalProperties: false,
        properties: { text: { type: "string", minLength: 1, maxLength: 500 },
          status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] } },
      } } },
    } as unknown as TSchema,
    executionMode: "sequential",
    async execute(_toolCallId, params) {
      const todos = params.todos as { text: string; status: string }[];
      if (todos.some((todo) => !todo.text.trim() || /[\x00-\x1f\x7f]/.test(todo.text))) {
        throw new Error("Each checklist item needs non-empty, single-line text");
      }
      if (Buffer.byteLength(JSON.stringify(params)) > 128 * 1024) throw new Error("Checklist is too large to display");
      const done = todos.filter((item) => item.status === "completed").length;
      return { content: [{ type: "text", text: `Updated plan: ${done}/${todos.length} completed.` }], details: {} };
    },
  });
}
