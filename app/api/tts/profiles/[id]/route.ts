import { NextRequest } from "next/server";
import fs from "fs/promises";
import { getProfile, getProfiles, deleteProfile, updateProfile, publicPathToAbs } from "@/lib/storage";
import { refreshProfilePrompt } from "@/lib/profile-prompt";
import { deleteProfileTakes, profileTakes } from "@/lib/corpus";
import { EMOTIONS } from "@/lib/reading-scripts";
import type { Language, VoiceProfile } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const profile = await getProfile(id);
  if (!profile) return Response.json({ error: "Profile not found" }, { status: 404 });
  const takes = await profileTakes(profile);
  return Response.json({ ...profile, takes });
}

/** Edit name, description, language or emotion. The prompt and its transcript are derived from accepted takes. */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const profile = await getProfile(id);
  if (!profile) return Response.json({ error: "Profile not found" }, { status: 404 });
  const body = (await request.json()) as Partial<{ name: string; description: string; language: Language; emotion: string }>;
  const patch: Partial<VoiceProfile> = { updatedAt: new Date().toISOString() };
  if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim();
  if (typeof body.description === "string") patch.description = body.description;
  if (body.language === "zh" || body.language === "en") patch.language = body.language;
  if (typeof body.emotion === "string" && EMOTIONS.some((e) => e.id === body.emotion)) patch.emotion = body.emotion;
  const language = patch.language ?? profile.language;
  const emotion = patch.emotion ?? profile.emotion;
  const recategorised = language !== profile.language || emotion !== profile.emotion;
  // One profile per category: takes belong to a profile by category, so two profiles of one
  // category would share (and on deletion delete) each other's takes.
  if (recategorised && (await getProfiles()).some((p) => p.id !== id && p.language === language && p.emotion === emotion)) {
    return Response.json({ error: `A ${language} ${emotion} profile already exists.` }, { status: 409 });
  }
  const updated = await updateProfile(id, patch);
  if (!updated) return Response.json({ error: "Profile not found" }, { status: 404 });
  // Its takes are now another category's: the prompt is rebuilt from the new category.
  return Response.json(recategorised ? ((await refreshProfilePrompt(updated)) ?? updated) : updated);
}

/** Recompute the derived prompt (after takes changed elsewhere). */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const profile = await getProfile(id);
  if (!profile) return Response.json({ error: "Profile not found" }, { status: 404 });
  const updated = await refreshProfilePrompt(profile);
  if (!updated) return Response.json({ error: "Profile not found" }, { status: 404 });
  return Response.json(updated);
}

/** Delete the profile, every take of its category (files included) and its derived prompt. */
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const profile = await getProfile(id);
  if (!profile) return Response.json({ error: "Profile not found" }, { status: 404 });
  const removedTakes = await deleteProfileTakes(profile);
  for (const p of [profile.referenceAudioPath, profile.promptAudioPath]) {
    if (!p) continue;
    await fs.unlink(publicPathToAbs(p)).catch(() => undefined);
  }
  await deleteProfile(id);
  return Response.json({ success: true, removedTakes });
}
