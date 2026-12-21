// Playoff Chopped tools. Read only from content/playoffs/2026-chopped.json.
// Regular-season X-Belt / X-Lock data is out of scope for this extension.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getData } from "@/lib/content";
import { errorResult, jsonResult } from "./helpers";

const CHOPPED_KEY = "playoffs/2026-chopped";

interface ChoppedRound {
  round: number;
  name: string;
  matchup_week: number | null;
  final: boolean;
  published: boolean;
  chop_count: number;
  chop_line_points: number | null;
  chop_margin: number | null;
  chopped_roster_ids: number[];
  surviving_roster_ids: number[];
  waiver_drops: unknown[];
  standings: unknown[];
  nfl?: unknown;
}

interface ChoppedDoc {
  season: string;
  kind: string;
  name: string | null;
  league_id: string;
  cloned_from: string | null;
  status: string | null;
  num_teams: number | null;
  member_count: number;
  roster_positions: string[];
  waiver_budget: number | null;
  members: unknown[];
  draft: {
    draft_id: string | null;
    status: string | null;
    start_time: number | null;
    draft_order: unknown;
  } | null;
  detection: unknown;
  chop_counts: number[];
  rounds: ChoppedRound[];
  survival: unknown[];
  champion: unknown;
}

function loadChopped(): ChoppedDoc | undefined {
  return getData<ChoppedDoc>(CHOPPED_KEY);
}

function predraftNote(doc: ChoppedDoc): string | null {
  const status = doc.status ?? "";
  const draftStatus = doc.draft?.status ?? "";
  if (status === "pre_draft" || draftStatus === "pre_draft" || status === "drafting") {
    return "Playoff Chopped is still pre-draft. Rosters, FAAB, and draft time come from the live sync and can still change while the IN/OUT roll call is open.";
  }
  return null;
}

export function registerChoppedTools(server: McpServer): void {
  server.registerTool(
    "fx_get_chopped_status",
    {
      title: "Get Playoff Chopped status",
      description:
        "Playoff Chopped league chopped+$CREWED: survival, FAAB remaining, draft time, " +
        "chop counts, and detection flags. Isolated from the regular-season HQ files. " +
        "X-Belt and X-Lock do not apply here. Handles the pre-draft state without inventing rosters.",
    },
    async () => {
      const doc = loadChopped();
      if (!doc) {
        return jsonResult({
          available: false,
          note: "content/playoffs/2026-chopped.json is not bundled yet. Run npm run sync:chopped.",
        });
      }
      return jsonResult({
        available: true,
        season: doc.season,
        name: doc.name,
        league_id: doc.league_id,
        cloned_from: doc.cloned_from,
        status: doc.status,
        num_teams: doc.num_teams,
        member_count: doc.member_count,
        roster_positions: doc.roster_positions,
        waiver_budget: doc.waiver_budget,
        draft: doc.draft,
        detection: doc.detection,
        chop_counts: doc.chop_counts,
        survival: doc.survival,
        champion: doc.champion,
        members: doc.members,
        note: predraftNote(doc),
      });
    },
  );

  server.registerTool(
    "fx_get_chopped_round",
    {
      title: "Get a Playoff Chopped round",
      description:
        "One Playoff Chopped round (1 Wild Card, 2 Divisional, 3 Conference, 4 Super Bowl). " +
        "Returns points ranking for every roster, including rows with a null matchup_id, " +
        "plus chop line, margin, waiver drops, and NFL bye or elimination exposure when available.",
      inputSchema: {
        round: z
          .number()
          .int()
          .min(1)
          .max(4)
          .describe("Chopped round: 1 Wild Card, 2 Divisional, 3 Conference, 4 Super Bowl."),
      },
    },
    async ({ round }) => {
      const doc = loadChopped();
      if (!doc) {
        return jsonResult({
          available: false,
          round,
          note: "content/playoffs/2026-chopped.json is not bundled yet. Run npm run sync:chopped.",
        });
      }
      const found = doc.rounds.find((r) => r.round === round);
      if (!found) return errorResult(`No chopped round ${round} in the bundled file.`);
      return jsonResult({
        available: true,
        season: doc.season,
        league_id: doc.league_id,
        status: doc.status,
        waiver_budget: doc.waiver_budget,
        note: predraftNote(doc),
        round: found,
      });
    },
  );
}
