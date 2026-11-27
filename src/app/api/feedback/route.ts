import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@libsql/client";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

/**
 * Feedback & bug reports.
 *
 * POST /api/feedback  { kind: "feedback" | "bug", message, page? }
 *
 * - kind is one of two tags shown in the dialog ("Feedback" or "Bug") so
 *   reports arrive pre-triaged
 * - `page` is the hash route the user was on (auto-collected context)
 * - lightweight in-memory rate limit (5/hour per IP) to stop spam
 * - on Turso deploys the table is created on first use — serverless
 *   databases can't be reached by `prisma db push` from this sandbox
 */

const MAX_MESSAGE = 2000;
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 60 * 60 * 1000;

const hits = new Map<string, number[]>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const list = (hits.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (list.length >= RATE_LIMIT) {
    hits.set(ip, list);
    return true;
  }
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 500) {
    // opportunistic cleanup so the map never grows unbounded
    for (const [key, ts] of hits) {
      if (ts.every((t) => now - t >= RATE_WINDOW_MS)) hits.delete(key);
    }
  }
  return false;
}

/**
 * Ensure the Feedback table exists on the remote (Turso) database.
 * `prisma db push` only ever touches the local SQLite file, so a schema
 * change would otherwise be missing on the deployed database until
 * someone runs it manually. CREATE TABLE IF NOT EXISTS is idempotent and
 * cheap; we run it at most once per server instance.
 */
let tableReady: Promise<void> | null = null;
function ensureTursoTable(): Promise<void> {
  if (!tableReady) {
    tableReady = (async () => {
      const url = process.env.TURSO_DATABASE_URL;
      if (!url) return; // local SQLite — db:push handles it
      const client = createClient({
        url,
        authToken: process.env.TURSO_AUTH_TOKEN,
      });
      await client.execute(
        `CREATE TABLE IF NOT EXISTS "Feedback" (
           "id" TEXT NOT NULL PRIMARY KEY,
           "kind" TEXT NOT NULL,
           "message" TEXT NOT NULL,
           "page" TEXT,
           "userAgent" TEXT,
           "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
         )`
      );
    })().catch((err) => {
      // reset so a transient failure can be retried on the next request
      tableReady = null;
      throw err;
    });
  }
  return tableReady;
}

export async function POST(
  req: NextRequest
): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid request body." },
      { status: 400 }
    );
  }

  const { kind, message, page } = (body ?? {}) as Record<string, unknown>;

  if (kind !== "feedback" && kind !== "bug") {
    return NextResponse.json(
      { ok: false, error: "Pick a tag: feedback or bug." },
      { status: 400 }
    );
  }
  const text = typeof message === "string" ? message.trim() : "";
  if (text.length < 3) {
    return NextResponse.json(
      { ok: false, error: "Tell us a little more (at least 3 characters)." },
      { status: 400 }
    );
  }
  if (text.length > MAX_MESSAGE) {
    return NextResponse.json(
      { ok: false, error: `Too long — keep it under ${MAX_MESSAGE} characters.` },
      { status: 400 }
    );
  }

  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "anonymous";
  if (rateLimited(ip)) {
    return NextResponse.json(
      { ok: false, error: "Whoa, easy — you've already sent a few. Try again later." },
      { status: 429 }
    );
  }

  const context =
    typeof page === "string" && page.length > 0 ? page.slice(0, 200) : null;
  const userAgent = req.headers.get("user-agent")?.slice(0, 300) ?? null;

  try {
    await ensureTursoTable();
    await db.feedback.create({
      data: {
        kind,
        message: text,
        page: context,
        userAgent,
      },
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[feedback] save failed:", err);
    return NextResponse.json(
      { ok: false, error: "Couldn't save your report right now — please try again." },
      { status: 503 }
    );
  }
}
