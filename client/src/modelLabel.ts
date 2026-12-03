export type CatalogModel = {
  id: string;
  display_name?: string;
  is_default?: boolean;
};

// Only a recognizable hyphenated family + dotted numeric version + optional
// variant gets a display label. Never guess at opaque model identifiers: an
// unknown shape must be shown verbatim and still be sent unchanged to the pilot.
function formatHyphenatedModelId(raw: string): string {
  const parts = raw.split("-");
  const versionParts = parts.map((part, index) => /^\d+(?:\.\d+)+$/.test(part) ? index : -1).filter((index) => index >= 0);
  if (versionParts.length !== 1) return raw;
  const versionIndex = versionParts[0]!;
  const family = parts.slice(0, versionIndex);
  const variant = parts.slice(versionIndex + 1);
  const namePart = /^[a-z][a-z0-9]*$/i;
  if (family.length === 0 || ![...family, ...variant].every((part) => namePart.test(part))) return raw;
  const title = (part: string) => part[0]!.toUpperCase() + part.slice(1).toLowerCase();
  return `${family.map(title).join(" ")} ${parts[versionIndex]}${variant.length ? ` (${variant.map(title).join(" ")})` : ""}`;
}

function defaultCatalogModelName(model: CatalogModel): string {
  const display = model.display_name?.trim();
  const slash = model.id.indexOf("/");
  if (display) {
    if (slash > 0) {
      const provider = model.id.slice(0, slash);
      const suffix = ` (${provider})`;
      if (display.endsWith(suffix) && display.length > suffix.length) {
        return display.slice(0, -suffix.length);
      }
    }
    return display;
  }
  const leaf = slash > 0 ? model.id.slice(slash + 1) : model.id;
  return formatHyphenatedModelId(leaf);
}

export function displayModelLabel(raw: string, models?: readonly CatalogModel[]): string {
  if (raw === "pi-default") {
    const activeDefault = models?.find((model) => model.is_default);
    return activeDefault ? `Default (${defaultCatalogModelName(activeDefault)})` : "Default";
  }
  const matched = models?.find((model) => model.id === raw);
  if (matched?.display_name?.trim()) return matched.display_name.trim();
  return formatHyphenatedModelId(raw);
}
