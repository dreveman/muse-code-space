import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeQuestions, normalizeQuestionAnswers } from "./pi-questions.mjs";

const backgrounds = new Set(["grid", "dots", "blank"]);
function normalizeForm(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 4) throw new Error("AskUserRichForm requires 1–4 questions");
  const kinds = raw.map((q) => {
    const kind = q?.kind === "sketch" ? "embed" : q?.kind === "image" ? "file" : q?.kind;
    return ["choice", "text", "file", "embed"].includes(kind) ? kind : q?.options?.length ? "choice" : "text";
  });
  const normalized = normalizeQuestions(raw.map((q, i) => ({ id: q?.id ?? `q-${i + 1}`, header: q?.header,
    question: q?.question, ...(kinds[i] === "choice" ? { options: q?.options, selection: q?.selection } : {}),
  })));
  const names = new Set();
  return normalized.map((q, i) => {
    if (names.has(q.question)) throw new Error("Question text must be unique in a rich form");
    names.add(q.question);
    const source = raw[i];
    const kind = kinds[i];
    if (kind === "choice" && (q.options.length < 2 || q.options.length > 4)) throw new Error("Offer 2–4 options per choice question");
    const config = source.embed ?? (source.kind === "sketch" || source.canvasPreset ? { type: "scratchpad", ...source.canvasPreset } : null);
    const background = backgrounds.has(config?.background) ? config.background : undefined;
    return { ...q, kind, required: source.required !== false,
      ...(typeof source.placeholder === "string" ? { placeholder: source.placeholder.slice(0, 500) } : {}),
      ...(kind === "embed" && typeof config?.type === "string" ? { embed: { type: config.type.slice(0, 100), background } } : {}),
    };
  });
}

function validatedAttachment(att) {
  if (!att || typeof att.base64Data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(att.base64Data) || att.base64Data.length > 14_000_000) {
    throw new Error("Invalid attached file");
  }
  const bytes = Buffer.from(att.base64Data, "base64");
  if (!bytes.length || bytes.length > 10 * 1024 * 1024) throw new Error("File must be 10 MiB or smaller");
  const extension = new Map([["image/png", "png"], ["image/jpeg", "jpg"], ["image/gif", "gif"], ["image/webp", "webp"],
    ["application/pdf", "pdf"], ["application/json", "json"], ["text/plain", "txt"], ["text/markdown", "md"]]).get(String(att.mediaType ?? "").toLowerCase()) ?? "bin";
  return { bytes, extension };
}

function saveAttachment(workspace, file) {
  if (!workspace || !lstatSync(workspace).isDirectory()) throw new Error("Companion workspace unavailable");
  const cs = join(workspace, ".code-space");
  mkdirSync(cs, { recursive: true, mode: 0o700 });
  if (!lstatSync(cs).isDirectory()) throw new Error("Unsafe Code Space attachment directory");
  try { writeFileSync(join(cs, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const relative = ".code-space/inputs";
  const dir = join(workspace, relative);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("Unsafe Code Space attachment directory");
  const name = `${randomUUID()}.${file.extension}`;
  writeFileSync(join(dir, name), file.bytes, { flag: "wx", mode: 0o600 });
  return `${relative}/${name}`;
}

export function createRichInputs(publish) {
  const pending = new Map();
  function settle(id, result) {
    const input = pending.get(id);
    if (!input) return;
    clearTimeout(input.timer);
    pending.delete(id);
    input.resolve(result);
    publish(input.logId, { type: "user_input_settled", userInputId: id });
  }
  const reply = (data) => ({ ok: true, text: JSON.stringify(data) });
  return {
    request(entry, args) {
      const turnId = entry.session.turn?.turnId;
      if (!turnId || entry.session.turn.cancelled) return { ok: false, error: "No active companion turn" };
      let questions;
      try { questions = normalizeForm(args?.questions ?? args?.steps); }
      catch (error) { return { ok: false, error: error.message }; }
      const raw = args?.timeout;
      const timeout = raw === null ? null : Number.isFinite(raw) && raw > 0 ? Math.min(raw <= 3600 ? raw * 1000 : raw, 3600000) : 180000;
      const userInputId = `rich-${randomUUID()}`;
      const data = { userInputId, turnId, questions, autoResolutionMs: timeout, rich: true,
        title: typeof args?.title === "string" ? args.title.trim().slice(0, 200) : null };
      return new Promise((resolve) => {
        const timer = timeout === null ? null : setTimeout(() => settle(userInputId, reply({ answered: false, timedOut: true, answers: {} })), timeout);
        timer?.unref();
        pending.set(userInputId, { data, timer, resolve, logId: entry.logId });
        publish(entry.logId, { type: "user_input_requested", ...data });
      });
    },
    list(logId) { return [...pending.values()].filter((input) => input.logId === logId).map((input) => input.data); },
    finish(logId, turnId) {
      for (const [id, input] of pending) if (input.logId === logId && (!turnId || turnId === input.data.turnId)) {
        settle(id, reply({ answered: false, skipped: true, answers: {} }));
      }
    },
    respond(entry, id, answers) {
      const input = pending.get(id);
      if (!input || input.logId !== entry?.logId) return false;
      if (answers === null) { settle(id, reply({ answered: false, skipped: true, answers: {} })); return true; }
      const supplied = new Map();
      for (const answer of answers) {
        if (!input.data.questions.some((q) => q.id === answer?.questionId) || supplied.has(answer.questionId)) throw new Error("Unknown or duplicate rich form answer");
        supplied.set(answer.questionId, answer);
      }
      const values = input.data.questions.map((q) => {
        const a = supplied.get(q.id);
        const freeText = typeof a?.freeText === "string" ? a.freeText.trim().slice(0, 2000) : "";
        if (a?.attachment && (q.kind === "file" || q.kind === "embed")) return { q, file: validatedAttachment(a.attachment), freeText };
        if (a?.attachment || (q.kind === "file" && q.required)) throw new Error("Invalid attachment for this question");
        if (!q.required && !freeText && !a?.selectedLabel && !a?.selectedLabels?.length) return { q, value: "" };
        if (q.kind !== "choice") {
          if (!freeText) throw new Error(`Missing answer for ${q.id}`);
          return { q, value: freeText };
        }
        const [answer] = normalizeQuestionAnswers([q], [a]);
        return { q, value: answer.selectedLabels ?? answer.selectedLabel ?? answer.freeText };
      });
      const result = Object.fromEntries(values.map(({ q, value, file, freeText }) => {
        const path = file ? saveAttachment(entry.meta.workspaceRoot, file) : null;
        return [q.question, path ? freeText ? `${path} (${freeText})` : path : value];
      }));
      settle(id, reply({ answered: true, answers: result }));
      return true;
    },
  };
}
