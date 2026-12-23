import { requireAllowedUser, serviceDatabase } from "@/lib/access";
import { NextRequest, NextResponse } from "next/server";

export async function PUT(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireAllowedUser(request);
    const { id } = await context.params;
    const { externalId, chapterNumber, readAt } = await request.json() as { externalId?: string; chapterNumber?: number | null; readAt?: string };
    if (!externalId || !Number.isInteger(chapterNumber) || !chapterNumber || chapterNumber < 1) return NextResponse.json({ error: "Thiếu chương đang đọc." }, { status: 400 });
    const database = serviceDatabase();
    // Order navigation by time so moving back to an earlier chapter works.
    const now = Date.now();
    const requestedAt = Date.parse(readAt ?? "");
    const timestamp = new Date(Number.isFinite(requestedAt) && requestedAt <= now + 30000 ? Math.min(requestedAt, now) : now).toISOString();
    const { error } = await database.from("books")
      .update({ last_read_external_id: externalId, last_read_number: chapterNumber, updated_at: timestamp })
      .eq("id", id)
      .eq("owner_id", user.id)
      .lte("updated_at", timestamp);
    if (error) throw error;
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Không lưu được tiến độ." }, { status: 400 });
  }
}
