import type { HttpVerb, Target } from "./parser";

/**
 * Normalize a value the way Datadog normalizes metric tags, so a resource like `GET /tickets/:id`
 * can be matched against the `resource_name:get_/tickets/:id` tag on trace metrics.
 *
 * Rules (docs.datadoghq.com/getting_started/tagging): lowercase; keep letters, numbers, `_`, `-`,
 * `:`, `.` and `/`; everything else becomes `_`; collapse runs of `_`; trim leading and trailing
 * `_`; at most 200 characters.
 */
export function normalizeTagValue(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\-:./]/gu, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 200);
}

/** The raw resource name dd-trace gives the span, e.g. `GET /api/tickets/:id` or `TicketService.assign`. */
export function rawResourceName(target: Target): string {
  if (target.kind === "route") return `${target.verb} ${target.path}`;
  return `${target.className}.${target.methodName}`;
}

const ALL_VERBS: Exclude<HttpVerb, "ALL">[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
];

/**
 * Normalized `resource_name` tag values a target can show up as. `@All()` routes are recorded under
 * whichever verb the request used, so they expand to one key per verb.
 */
export function resourceKeys(target: Target): string[] {
  if (target.kind === "route" && target.verb === "ALL") {
    return ALL_VERBS.map((verb) => normalizeTagValue(`${verb} ${target.path}`));
  }
  return [normalizeTagValue(rawResourceName(target))];
}
