import { createHash, timingSafeEqual } from "node:crypto";
import { del, get, list, put } from "@vercel/blob";
import { NextRequest, NextResponse } from "next/server";
import { parseTransactionMessage } from "../../../transaction-import";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type PendingTransaction = ReturnType<typeof parseTransactionMessage>;
const PREFIX = "hsbc-inbox/";

function authorized(request: NextRequest) {
  const expected = process.env.HSBC_SYNC_TOKEN;
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || "";
  if (!expected || !supplied) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}

function unavailable() {
  return !process.env.HSBC_SYNC_TOKEN || !process.env.BLOB_READ_WRITE_TOKEN;
}

export async function POST(request: NextRequest) {
  if (unavailable()) return NextResponse.json({ error: "inbox_not_configured" }, { status: 503 });
  if (!authorized(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const length = Number(request.headers.get("content-length") || 0);
  if (length > 8192) return NextResponse.json({ error: "message_too_large" }, { status: 413 });
  let message: string;
  try {
    const body = await request.json();
    message = typeof body?.message === "string" ? body.message.trim() : "";
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  if (!message || message.length > 6000) return NextResponse.json({ error: "invalid_message" }, { status: 400 });

  const transaction: PendingTransaction = parseTransactionMessage(message);
  if (!transaction) return NextResponse.json({ error: "unsupported_message_format" }, { status: 422 });

  // Store only parsed fields in a private Blob. Never retain the full SMS.
  const pathname = `${PREFIX}${createHash("sha256").update(transaction.fingerprint).digest("hex")}.json`;
  try {
    await put(pathname, JSON.stringify(transaction), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: false,
      contentType: "application/json",
      cacheControlMaxAge: 60,
      ttlDays: 30,
    });
    return NextResponse.json({ ok: true, duplicate: false });
  } catch (error) {
    // A matching deterministic path means this notification was already queued.
    const existing = await get(pathname, { access: "private" }).catch(() => null);
    if (existing) return NextResponse.json({ ok: true, duplicate: true });
    console.error("Could not queue HSBC transaction", error);
    return NextResponse.json({ error: "inbox_unavailable" }, { status: 503 });
  }
}

export async function GET(request: NextRequest) {
  if (unavailable()) return NextResponse.json({ error: "inbox_not_configured" }, { status: 503 });
  if (!authorized(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  try {
    const result = await list({ prefix: PREFIX, limit: 100 });
    const pending = await Promise.all(result.blobs.map(async blob => {
      const value = await get(blob.pathname, { access: "private", useCache: false });
      if (!value || value.statusCode !== 200) return null;
      const transaction = JSON.parse(await new Response(value.stream).text()) as PendingTransaction;
      return transaction?.fingerprint ? transaction : null;
    }));
    return NextResponse.json({ pending: pending.filter(Boolean) });
  } catch (error) {
    console.error("Could not read HSBC inbox", error);
    return NextResponse.json({ error: "inbox_unavailable" }, { status: 503 });
  }
}

export async function DELETE(request: NextRequest) {
  if (unavailable()) return NextResponse.json({ error: "inbox_not_configured" }, { status: 503 });
  if (!authorized(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  let fingerprints: unknown;
  try { fingerprints = (await request.json())?.fingerprints; } catch { /* invalid body */ }
  if (!Array.isArray(fingerprints) || fingerprints.length > 50 || fingerprints.some(item => typeof item !== "string" || item.length > 100)) {
    return NextResponse.json({ error: "invalid_fingerprints" }, { status: 400 });
  }
  try {
    const paths = fingerprints.map(value => `${PREFIX}${createHash("sha256").update(value as string).digest("hex")}.json`);
    if (paths.length) await del(paths);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Could not acknowledge HSBC inbox items", error);
    return NextResponse.json({ error: "inbox_unavailable" }, { status: 503 });
  }
}
