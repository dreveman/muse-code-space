import { randomUUID } from "node:crypto";
import { PiRpc, piModelId, piText, supportedThinking } from "./pi-rpc.mjs";
import { QUESTION_TITLE, QUESTION_TOOL, normalizeQuestions, normalizeQuestionAnswers, readQuestionDialogPayload } from "./pi-questions.mjs";
import { adaptCodemodeDetails, adaptPiToolResult, toolArguments } from "./pi-tool-results.mjs";

// The existing web transcript renderer understands this normalized tool row.
const QUESTION_ROW = "request_user_input";

export class PiSession {
  constructor({ sessionId, publish, saveOutput, onModel, onExit, authorizeModel, ...rpcOptions }) {
    Object.assign(this, { sessionId, publish, saveOutput, onModel, authorizeModel });
    this.queue = [];
    this.inputs = new Map();
    this.rpc = new PiRpc({ ...rpcOptions, onEvent: (event) => this.event(event), onExit: (error) => {
      this.finish({ error: error.message });
      this.queue.length = 0;
      onExit(error);
    } });
  }

  get busy() { return Boolean(this.turn || this.queue.length || this.compacting); }

  async setModel(id) {
    const split = typeof id === "string" ? id.indexOf("/") : -1;
    if (split < 1 || split === id.length - 1) throw new Error("Choose a model as provider/model.");
    const model = await this.rpc.command("set_model", { provider: id.slice(0, split), modelId: id.slice(split + 1) });
    if (piModelId(model) !== id) throw new Error(`Could not select model ${id}`);
    if (this.authorizeModel) await this.authorizeModel(model);
    this.modelId = id;
    return model;
  }

  async sendUserTurn({ input, reasoningEffort, modelId, ifBusy, beforePrompt }) {
    if (this.rpc.error) throw this.rpc.error;
    const turn = { turnId: randomUUID(), input, reasoningEffort, modelId, beforePrompt };
    if (this.busy) {
      if (ifBusy !== "queue") throw new Error("A companion turn is already running");
      if (this.queue.length >= 16) throw new Error("The companion's turn queue is full");
      this.queue.push(turn);
      return { turnId: turn.turnId, queued: true };
    }
    await this.start(turn);
    return { turnId: turn.turnId, queued: false };
  }

  async start(turn) {
    this.turn = turn;
    turn.tools = new Map();
    turn.toolInputs = new Map();
    turn.codemodeChildren = new Map();
    turn.codemodeUpdateTimers = new Map();
    turn.blocks = new Map();
    try {
      if (turn.modelId && turn.modelId !== this.modelId) this.onModel(piModelId(await this.setModel(turn.modelId)));
      if (turn.reasoningEffort) {
        const { levels } = await this.rpc.command("get_available_thinking_levels");
        const level = supportedThinking(turn.reasoningEffort, levels);
        if (level) await this.rpc.command("set_thinking_level", { level });
      }
      if (this.authorizeModel) await this.authorizeActiveModel();
      if (turn.cancelled) { this.finish({ cancelled: true }); return; }
      turn.beforePrompt?.(turn.turnId);
      turn.promptSent = true;
      const message = turn.input.filter((i) => i.type === "text").map((i) => i.text).join("\n");
      const images = turn.input.filter((i) => i.type === "image").map((i) => ({ type: "image", data: i.base64Data, mimeType: i.mediaType }));
      const reply = await this.rpc.command("prompt", { message, ...(images.length ? { images } : {}) });
      if (this.turn === turn && reply?.disposition === "handled") this.finish({ cancelled: Boolean(turn.cancelled) });
    } catch (error) {
      // A lost prompt response has an unknown outcome. Do not send another
      // turn to this worker or replay the prompt on the next request.
      if (turn.promptSent && error.code !== "pi_command_rejected") {
        error.admissionUnknown = true;
        this.queue.length = 0;
        void this.rpc.close();
      }
      if (this.turn === turn) this.finish({ error: String(error.message).slice(0, 500) });
      throw error;
    }
  }

  finish({ cancelled = false, error } = {}) {
    const turn = this.turn;
    if (!turn) return;
    for (const timer of turn.codemodeUpdateTimers?.values() ?? []) clearTimeout(timer);
    turn.codemodeUpdateTimers?.clear();
    this.turn = null;
    for (const id of this.inputs.keys()) this.settleInput(id);
    this.publish(error ? { type: "turn_error", turnId: turn.turnId, error } :
      { type: "turn_completed", turnId: turn.turnId, outcome: cancelled ? "cancelled" : "completed", cancelled });
    queueMicrotask(() => this.drain());
  }

  drain() {
    if (this.turn || this.compacting || this.rpc.error) return;
    const turn = this.queue.shift();
    if (!turn) return;
    this.publish({ type: "host_turn_started", turnId: turn.turnId });
    void this.start(turn).catch(() => {}); // start() reports failures to the transcript
  }

  async interrupt() {
    const turn = this.turn;
    if (!turn) return null;
    this.queue.length = 0;
    turn.cancelled = true;
    for (const id of this.inputs.keys()) this.answerInput(id, null);
    if (turn.promptSent) await this.rpc.command("abort");
    return turn.turnId;
  }

  async authorizeActiveModel() {
    if (!this.authorizeModel) return;
    const { model } = await this.rpc.command("get_state");
    await this.authorizeModel(model);
  }

  async compact() {
    if (this.busy) throw new Error("Wait until the companion is idle before compacting");
    this.compacting = true;
    try {
      await this.authorizeActiveModel();
      await this.rpc.command("compact", {}, 5 * 60 * 1000);
    } finally { this.compacting = false; this.drain(); }
  }

  settleInput(id) {
    clearTimeout(this.inputs.get(id)?.timer);
    if (this.inputs.delete(id)) this.publish({ type: "user_input_settled", userInputId: id });
  }

  answerInput(id, answers) {
    const input = this.inputs.get(id);
    if (!input) return false;
    let response = { cancelled: true };
    if (answers !== null) {
      const shaped = normalizeQuestionAnswers(input.questions, answers);
      const [answer] = shaped;
      if (input.method === "structured") {
        response = { value: JSON.stringify(shaped) };
      } else if (input.method === "confirm") {
        if (!["Yes", "No"].includes(answer.selectedLabel)) throw new Error("Choose Yes or No");
        response = { confirmed: answer.selectedLabel === "Yes" };
      } else if (input.method === "select") {
        if (!answer.selectedLabel) throw new Error("Choose an offered option");
        response = { value: answer.selectedLabel };
      } else {
        if (typeof answer.freeText !== "string") throw new Error("Enter a text response");
        response = { value: answer.freeText };
      }
    }
    this.rpc.send({ type: "extension_ui_response", id, ...response });
    this.settleInput(id);
    return true;
  }

  requestInput(e) {
    const turn = this.turn;
    const cancel = () => this.rpc.send({ type: "extension_ui_response", id: e.id, cancelled: true });
    if (!turn || turn.cancelled) { cancel(); return; }
    if (typeof e.id !== "string" || !e.id || this.inputs.has(e.id)) return;
    const timeout = Number.isFinite(e.timeout) && e.timeout > 0 ? e.timeout : null;
    let method = e.method;
    let questions;
    if (method === "input" && e.title === QUESTION_TITLE) {
      try {
        const payload = readQuestionDialogPayload(e.placeholder);
        const row = turn.tools.get(payload.toolCallId) ?? turn.codemodeChildren?.get(payload.toolCallId);
        if (!row || row.tool !== QUESTION_ROW || row.status !== "inProgress") { cancel(); return; }
        questions = payload.questions;
        method = "structured";
      } catch { cancel(); return; }
    } else {
      const options = method === "confirm" ? ["Yes", "No"] : Array.isArray(e.options) ? e.options : [];
      questions = [{ id: e.id, header: String(e.title ?? "Question").slice(0, 120), question: String(e.message ?? e.title ?? "Input needed").slice(0, 2000),
        selection: { mode: "single" }, options: options.map((label) => ({ label })) }];
    }
    const data = { userInputId: e.id, turnId: turn.turnId, autoResolutionMs: timeout, questions };
    this.inputs.set(e.id, { ...data, method, timer: timeout ? setTimeout(() => this.settleInput(e.id), timeout) : null });
    this.publish({ type: "user_input_requested", ...data });
  }

  event(e) {
    if (e.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(e.method)) {
      this.requestInput(e);
      return;
    }
    const turn = this.turn;
    if (!turn) return;
    const item = (value) => this.publish({ type: "item", item: { ...value, turnId: turn.turnId } });
    if (e.type === "agent_settled") {
      const cancelled = e.aborted || turn.cancelled;
      this.finish({ cancelled, ...(cancelled ? {} : { error: turn.error }) });
    } else if (e.type === "agent_start") {
      turn.error = undefined; // a retry may replace the preceding provider error
    } else if (e.type === "message_start" && e.message?.role === "assistant") {
      turn.messageId = randomUUID();
      turn.blocks.clear();
    } else if (e.type === "message_update") {
      const update = e.assistantMessageEvent;
      if (update?.type !== "text_delta" || !turn.messageId) return;
      const index = update.contentIndex;
      const block = turn.blocks.get(index) ?? { text: "", at: 0 };
      block.text += update.delta;
      if (Date.now() - block.at >= 120) {
        item({ kind: "agentMessage", itemId: `${turn.messageId}:${index}`, status: "inProgress", text: block.text });
        block.at = Date.now();
      }
      turn.blocks.set(index, block);
    } else if (e.type === "message_end" && e.message?.role === "assistant") {
      if (e.message.stopReason === "error") turn.error = String(e.message.errorMessage ?? "Model provider request failed").slice(0, 500);
      if (!turn.messageId) turn.messageId = randomUUID();
      const content = Array.isArray(e.message.content) ? e.message.content : [{ type: "text", text: piText(e.message.content) }];
      for (const [index, block] of content.entries()) {
        if (block.type === "text" && block.text) item({ kind: "agentMessage", itemId: `${turn.messageId}:${index}`, status: "completed", text: block.text });
      }
    } else if (e.type === "message_end" && e.message?.role === "user") {
      item({ kind: "userMessage", itemId: randomUUID(), status: "completed", text: piText(e.message.content) });
    } else if (typeof e.toolCallId === "string" && ["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(e.type)) {
      const done = e.type === "tool_execution_end";
      // Nested tool calls made from a codemode script arrive with parentToolCallId.
      // Fold them into the parent codemode card instead of emitting duplicate
      // top-level transcript rows, while still harvesting verified file/diff metadata.
      if (typeof e.parentToolCallId === "string" && turn.tools.get(e.parentToolCallId)?.tool === "codemode") {
        const previousChild = turn.codemodeChildren.get(e.toolCallId);
        const childName = e.toolName ?? previousChild?.tool ?? "tool";
        const childQuestion = childName === QUESTION_TOOL || previousChild?.tool === QUESTION_ROW;
        if (!done && e.args !== undefined && ["read", "write", "edit"].includes(childName)) turn.toolInputs.set(e.toolCallId, e.args);
        const childInput = e.args ?? turn.toolInputs.get(e.toolCallId);
        if (done) turn.toolInputs.delete(e.toolCallId);
        const childResult = done ? e.result : e.partialResult;
        const childText = piText(childResult?.content);
        const childAdapted = done && e.isError === false ? adaptPiToolResult(childName, childInput, childResult, childText) : {};
        const childStatus = done ? (e.isError ? "failed" : "completed") : "inProgress";
        turn.codemodeChildren.set(e.toolCallId, {
          parentId: e.parentToolCallId,
          tool: childAdapted.tool ?? (childQuestion ? QUESTION_ROW : childName),
          status: childStatus,
          ...(childAdapted.writtenFile ? { writtenFile: childAdapted.writtenFile } : previousChild?.writtenFile ? { writtenFile: previousChild.writtenFile } : {}),
          ...(childAdapted.patch?.summary ? { patchSummary: childAdapted.patch.summary } : previousChild?.patchSummary ? { patchSummary: previousChild.patchSummary } : {}),
          ...(done && childText ? { outputPreview: childText.slice(0, 1000) } : previousChild?.outputPreview ? { outputPreview: previousChild.outputPreview } : {}),
        });
        return;
      }
      const previous = turn.tools.get(e.toolCallId);
      const itemId = previous?.itemId ?? randomUUID();
      const name = e.toolName ?? previous?.tool;
      const question = name === QUESTION_TOOL || previous?.tool === QUESTION_ROW;
      const codemode = name === "codemode" || previous?.tool === "codemode";
      if (!done && e.args !== undefined && ["read", "write", "edit"].includes(name)) turn.toolInputs.set(e.toolCallId, e.args);
      const input = e.args ?? turn.toolInputs.get(e.toolCallId);
      if (done) turn.toolInputs.delete(e.toolCallId);
      let args = e.args !== undefined ? toolArguments(name, e.args) : previous?.args;
      if (question && e.args !== undefined) {
        try { args = JSON.stringify({ questions: normalizeQuestions(e.args.questions) }); }
        catch { /* failed schema calls still have an ordinary raw tool row */ }
      }
      const result = done ? e.result : e.partialResult;
      const text = piText(result?.content);
      const adapted = done && e.isError === false ? adaptPiToolResult(name, input, result, text) : {};
      const codemodeData = codemode
        ? (result?.details || result?.usage || done
            ? adaptCodemodeDetails(result?.details, result?.usage, turn.codemodeChildren)
            : previous?.codemode)
        : undefined;
      const output = adapted.output ?? text;
      const status = done ? (e.isError ? "failed" : "completed") : "inProgress";
      const limit = question ? 65536 : 4000; // keep bounded answer JSON intact for the rich tool row
      const clipped = output.length > limit;
      const end = adapted.numbered && clipped ? output.lastIndexOf("\n", limit - 1) : -1;
      const toolRow = { kind: "toolCall", itemId, status,
        tool: adapted.tool ?? (question ? QUESTION_ROW : name), args: adapted.args ?? args,
        visibleOutput: output.slice(0, end > 0 ? end : limit),
        ...(adapted.writtenFile && { writtenFile: adapted.writtenFile }),
        ...(adapted.truncated ? { truncated: true } : {}),
        ...(codemodeData ? { codemode: codemodeData } : {}),
      };
      if (done && clipped) {
        const outputRef = this.saveOutput(itemId, output);
        if (outputRef) toolRow.outputRef = outputRef;
        else toolRow.truncated = true;
      }
      if (adapted.patch) {
        const patchRef = this.saveOutput(`${itemId}-patch`, JSON.stringify(adapted.patch.document), "tool_patch");
        if (patchRef) {
          toolRow.patchRef = patchRef;
          toolRow.patchSummary = adapted.patch.summary;
        }
      }
      turn.tools.set(e.toolCallId, toolRow);
      if (codemode && e.type === "tool_execution_update") {
        // Coalesce bursts of parallel sub-call updates while keeping live status responsive.
        if (!turn.codemodeUpdateTimers.has(e.toolCallId)) {
          const timer = setTimeout(() => {
            turn.codemodeUpdateTimers.delete(e.toolCallId);
            if (this.turn !== turn) return;
            const latest = turn.tools.get(e.toolCallId);
            if (latest && latest.status === "inProgress") item(latest);
          }, 80);
          timer.unref?.();
          turn.codemodeUpdateTimers.set(e.toolCallId, timer);
        }
        return;
      }
      if (codemode && done) {
        const pendingTimer = turn.codemodeUpdateTimers.get(e.toolCallId);
        if (pendingTimer) { clearTimeout(pendingTimer); turn.codemodeUpdateTimers.delete(e.toolCallId); }
      }
      item(toolRow);
    }
  }
}
