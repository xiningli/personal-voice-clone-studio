import { getArenaRounds, updateArenaRound, getProfile, publicPathToAbs } from "@/lib/storage";
import type { CandidateMetrics } from "@/lib/types";
import { computeMetrics } from "@/lib/tts-client";

export const maxDuration = 600;

/**
 * POST /api/arena/metrics — backfill objective metrics on candidates that lack them
 * (rounds made while the backend had no /v1/metrics, or after a metrics failure).
 * Body: { force?: boolean } recomputes every candidate.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { force?: boolean };
  const rounds = await getArenaRounds();
  let updated = 0;
  let skipped = 0;
  for (const round of rounds) {
    const profile = await getProfile(round.profileId);
    const fresh = new Map<string, CandidateMetrics>();
    for (const c of round.candidates) {
      const missing = !c.metrics || (c.metrics.wer === null && c.metrics.speakerSimilarity === null && c.metrics.reverbTailDb === null);
      if (!body.force && !missing) {
        skipped += 1;
        continue;
      }
      const metrics = await computeMetrics({
        wavAbsPath: publicPathToAbs(c.audioPath),
        text: round.text,
        referenceAbsPath: profile?.promptAudioPath ? publicPathToAbs(profile.promptAudioPath) : undefined,
        language: profile?.language === "zh" ? "zh" : "en",
      });
      const got = metrics.wer !== null || metrics.speakerSimilarity !== null || metrics.reverbTailDb !== null;
      if (got) {
        fresh.set(c.id, metrics);
        updated += 1;
      } else {
        skipped += 1;
      }
    }
    // Merge only the metrics into the round as stored now: this loop can run for minutes.
    if (fresh.size) {
      await updateArenaRound(round.id, (r) => ({
        ...r,
        candidates: r.candidates.map((c) => (fresh.has(c.id) ? { ...c, metrics: fresh.get(c.id) } : c)),
      }));
    }
  }
  return Response.json({ updated, skipped, rounds: rounds.length });
}
