// Companion tools use the pilot's connection, never exposing OAuth credentials.
import { GOOGLE_NOT_CONNECTED, GOOGLE_READ_LIMIT } from "./google.mjs";

const str = (description) => ({ type: "string", description });
function tool(name, title, description, properties, required) {
  return { name, title, description, inputSchema: { type: "object", properties, required, additionalProperties: false } };
}

export const GOOGLE_TOOLS = [
  tool("drive_search", "Search Google Drive", "Search Drive by name or indexed text. Returns file IDs, names, MIME types, modification times and links when available.", {
    query: str("Search text, not a Drive query expression."),
    mime_type: str("Optional exact MIME type."),
    limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
  }, ["query"]),
  tool("drive_read", "Read a Google Drive file", "Read a Google Doc (Markdown when available), presentation (slide text), spreadsheet (first sheet as CSV), or plain-text file. Large results are truncated.", {
    file_id: str("Drive file ID from drive_search."),
  }, ["file_id"]),
  tool("drive_upload", "Upload text to Google Drive", "Create a file in Drive from inline text. Returns its ID and link when available.", {
    name: str("File name."), content: str("Inline text to upload (up to 1 MiB)."), mime_type: str("Defaults to text/plain."), folder_id: str("Optional parent folder ID."),
  }, ["name", "content"]),
  tool("docs_create", "Create a Google Doc", "Create a Google Doc with inline text. Returns its ID and link.", {
    title: str("Document title."), content: str("Initial plain text (up to 1 MiB)."),
  }, ["title", "content"]),
  tool("docs_append", "Append to a Google Doc", "Append plain text to the end of an existing Google Doc. Include a leading newline if needed.", {
    document_id: str("Google Doc ID."), text: str("Text to append (up to 1 MiB)."),
  }, ["document_id", "text"]),
  tool("slides_create", "Create a Google Slides presentation", "Create a title slide followed by up to 50 title-and-body slides. Returns its ID and link.", {
    title: str("Presentation title."),
    slides: { type: "array", maxItems: 50, items: { type: "object", properties: { title: str("Slide title."), body: str("Slide body text.") }, required: ["title", "body"], additionalProperties: false } },
  }, ["title", "slides"]),
];

const GOOGLE_TOOL_NAMES = new Set(GOOGLE_TOOLS.map(({ name }) => name));
export const isGoogleTool = (name) => GOOGLE_TOOL_NAMES.has(name);

export function createGoogleToolset(client) {
  const fail = (text) => ({ text, isError: true });
  return {
    async call(_entry, name, args) {
      if (!client.isConnected()) return fail(GOOGLE_NOT_CONNECTED);
      try {
        let value;
        switch (name) {
          case "drive_search": value = await client.search(args); break;
          case "drive_read": {
            const { text, format, truncated } = await client.read(args);
            return { text: `${format}:\n\n${text}${truncated ? `\n\n[Truncated at ${GOOGLE_READ_LIMIT / 1024} KiB.]` : ""}` };
          }
          case "drive_upload": value = await client.upload(args); break;
          case "docs_create": value = await client.createDoc(args); break;
          case "docs_append": value = await client.appendDoc(args); break;
          case "slides_create": value = await client.createSlides(args); break;
          default: return fail("Unknown Google tool.");
        }
        return { text: JSON.stringify(value, null, 2) };
      } catch (error) {
        return fail(error instanceof Error ? error.message : "Google request failed.");
      }
    },
  };
}
