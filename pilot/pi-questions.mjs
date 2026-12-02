// Code Space's RPC convention for structured questions. Pi's generic input
// dialog carries a versioned payload; credentials and provider config play no
// part in the exchange. The web app continues to use its existing question API.
export const QUESTION_TOOL = "AskUserQuestion";
export const QUESTION_TITLE = "code-space:ask:v1";
const MAX_PAYLOAD = 64 * 1024;
const string = (maxLength, minLength = 1) => ({ type: "string", minLength, maxLength });
const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const array = (items, maxItems, minItems = 0) => ({ type: "array", items, maxItems, minItems });
const count = { type: "integer", minimum: 1, maximum: 10 };

export const questionParameters = object({
  questions: array(object({
    id: { ...string(100), description: "Optional stable ID used to identify this answer; defaults to question-1, question-2, etc." },
    header: { ...string(120), description: "Optional short heading." },
    question: string(2000),
    multiSelect: { type: "boolean", description: "Allow several choices. For explicit limits, use selection instead." },
    selection: object({ mode: { type: "string", enum: ["single", "multiple"] }, minSelections: count, maxSelections: count }, ["mode"]),
    options: array(object({
      label: string(500), description: string(1000),
      preview: { anyOf: [string(4000), object({ format: { type: "string", enum: ["text", "markdown"] }, content: string(4000) }, ["content"])] },
    }, ["label"]), 10),
  }, ["question"]), 10, 1),
  timeoutMs: { type: "integer", minimum: 1000, maximum: 3600000, description: "Optional wait limit in milliseconds. Default: wait until answered or skipped." },
}, ["questions"]);

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
function cleanText(value, max, label) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new Error(`${label} must be non-empty text of at most ${max} characters`);
  }
  return value.trim();
}

export function normalizeQuestions(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 10) throw new Error("Ask between one and ten questions");
  const ids = new Set();
  const questions = raw.map((q, index) => {
    if (!record(q)) throw new Error("Invalid question");
    const id = q.id ?? `question-${index + 1}`;
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(id) || Object.hasOwn(Object.prototype, id) || ids.has(id)) {
      throw new Error("Question IDs must be unique letters, numbers, hyphens, or underscores");
    }
    ids.add(id);
    const question = cleanText(q.question, 2000, "Question");
    const header = q.header === undefined ? undefined : cleanText(q.header, 120, "Header");
    const optionList = q.options ?? [];
    if (!Array.isArray(optionList) || optionList.length > 10) throw new Error("Offer at most ten options per question");
    const labels = new Set();
    const options = optionList.map((o) => {
      if (!record(o)) throw new Error("Invalid option");
      const label = cleanText(o.label, 500, "Option label");
      if (labels.has(label)) throw new Error("Option labels must be unique within a question");
      labels.add(label);
      const description = o.description === undefined ? undefined : cleanText(o.description, 1000, "Option description");
      let preview;
      if (o.preview !== undefined) {
        const format = record(o.preview) ? o.preview.format ?? "text" : "text";
        if (format !== "text" && format !== "markdown") throw new Error("Unsupported option preview format");
        preview = { format, content: cleanText(record(o.preview) ? o.preview.content : o.preview, 4000, "Option preview") };
      }
      return { label, ...(description && { description }), ...(preview && { preview }) };
    });
    if (q.selection !== undefined && !record(q.selection)) throw new Error("Invalid selection rules");
    if (q.multiSelect !== undefined && typeof q.multiSelect !== "boolean") throw new Error("Invalid multiSelect flag");
    const mode = q.selection?.mode ?? (q.multiSelect ? "multiple" : "single");
    if (mode !== "single" && mode !== "multiple") throw new Error("Invalid selection mode");
    if (q.selection && q.multiSelect !== undefined && q.multiSelect !== (mode === "multiple")) throw new Error("Conflicting selection rules");
    const min = q.selection?.minSelections ?? 1;
    const max = q.selection?.maxSelections ?? (mode === "single" ? 1 : options.length);
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || min > max ||
        (mode === "multiple" ? max > options.length : min !== 1 || max !== 1)) {
      throw new Error(`Invalid selection bounds for ${id}`);
    }
    return { id, ...(header && { header }), question,
      selection: mode === "multiple" ? { mode, minSelections: min, maxSelections: max } : { mode }, options };
  });
  if (Buffer.byteLength(JSON.stringify(questions), "utf8") > MAX_PAYLOAD - 1024) throw new Error("Question payload is too large");
  return questions;
}

export function questionDialogPayload(toolCallId, questions) {
  return JSON.stringify({ toolCallId, questions });
}

export function readQuestionDialogPayload(raw) {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_PAYLOAD) throw new Error("Invalid question payload");
  const data = JSON.parse(raw);
  if (typeof data?.toolCallId !== "string" || !data.toolCallId || data.toolCallId.length > 500) throw new Error("Missing question tool call ID");
  return { toolCallId: data.toolCallId, questions: normalizeQuestions(data.questions) };
}

// Validate at the RPC boundary, even if an answer bypassed the web action.
// Return a canonical form that the model and rich transcript renderer share.
export function normalizeQuestionAnswers(questions, raw) {
  if (!Array.isArray(raw) || raw.length !== questions.length) throw new Error("Answer every question exactly once");
  const byId = new Map(raw.map((a) => [a?.questionId, a]));
  if (byId.size !== raw.length) throw new Error("Duplicate question answer");
  return questions.map((q) => {
    const a = byId.get(q.id);
    if (!record(a)) throw new Error(`Missing answer for ${q.id}`);
    if (a.selectedLabel !== undefined && a.selectedLabels !== undefined) throw new Error(`Conflicting selections for ${q.id}`);
    const labels = a.selectedLabels ?? (a.selectedLabel !== undefined ? [a.selectedLabel] : []);
    if (!Array.isArray(labels)) throw new Error(`Invalid selection for ${q.id}`);
    const note = a.note === undefined ? undefined : cleanText(a.note, 500, "Answer note");
    if (a.freeText !== undefined) {
      if (labels.length) throw new Error(`Choose options or write an answer for ${q.id}, not both`);
      return { questionId: q.id, freeText: cleanText(a.freeText, 500, "Answer"), ...(note && { note }) };
    }
    const { mode, minSelections = 1, maxSelections = 1 } = q.selection;
    if (labels.length < minSelections || labels.length > maxSelections || new Set(labels).size !== labels.length ||
        !labels.every((label) => q.options.some((o) => o.label === label))) throw new Error(`Invalid selection for ${q.id}`);
    return { questionId: q.id, ...(mode === "multiple" ? { selectedLabels: labels } : { selectedLabel: labels[0] }), ...(note && { note }) };
  });
}
