import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { onError, conflict, notFound } from "../lib/errors.js";

/**
 * Prisma constraint violations used to fall through to the generic 500, so a
 * duplicate hostname or a dangling FK looked like a RackMap crash.
 */
function appThatThrows(err: Error) {
  const app = new Hono();
  app.onError(onError);
  app.get("/x", () => {
    throw err;
  });
  return app;
}

async function statusAndBody(err: Error): Promise<{ status: number; body: { error: { code: string; message: string } } }> {
  const res = await appThatThrows(err).request("http://localhost/x");
  return { status: res.status, body: (await res.json()) as { error: { code: string; message: string } } };
}

/** Shaped like PrismaClientKnownRequestError without importing the generated client. */
function prismaError(code: string, meta?: Record<string, unknown>) {
  const err = new Error(`Prisma error ${code}`) as Error & { code: string; meta?: unknown; name: string };
  err.name = "PrismaClientKnownRequestError";
  err.code = code;
  if (meta) err.meta = meta;
  return err;
}

describe("onError translates Prisma constraint violations", () => {
  it("maps a unique-constraint violation to 409 and names the field", async () => {
    const { status, body } = await statusAndBody(prismaError("P2002", { target: ["hostname"] }));
    expect(status).toBe(409);
    expect(body.error.code).toBe("CONFLICT");
    expect(body.error.message).toContain("hostname");
  });

  it("handles a compound unique target", async () => {
    const { status, body } = await statusAndBody(prismaError("P2002", { target: ["tenantId", "name"] }));
    expect(status).toBe(409);
    expect(body.error.message).toContain("tenantId, name");
  });

  it("still answers 409 without a usable meta.target", async () => {
    const { status, body } = await statusAndBody(prismaError("P2002"));
    expect(status).toBe(409);
    expect(body.error.code).toBe("CONFLICT");
  });

  it("maps a foreign-key failure to 400 and names the column, not the table", async () => {
    const { status, body } = await statusAndBody(prismaError("P2003", { field: "server_locations_locationId_fkey" }));
    expect(status).toBe(400);
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.error.message).toContain("locationId");
    // The raw index name would leak the table naming scheme for no benefit.
    expect(body.error.message).not.toContain("server_locations");
    expect(body.error.message).not.toContain("_fkey");
  });

  it("maps a missing-row error to 404", async () => {
    const { status, body } = await statusAndBody(prismaError("P2025"));
    expect(status).toBe(404);
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("maps value-too-long to 400", async () => {
    const { status } = await statusAndBody(prismaError("P2000"));
    expect(status).toBe(400);
  });

  it("leaves unrelated Prisma codes as 500", async () => {
    const { status, body } = await statusAndBody(prismaError("P1001", { target: "db" }));
    expect(status).toBe(500);
    expect(body.error.code).toBe("INTERNAL");
  });

  it("does not treat an arbitrary object with a code field as Prisma", async () => {
    const err = Object.assign(new Error("nope"), { code: "NOT_A_PRISMA_CODE" });
    const { status } = await statusAndBody(err);
    expect(status).toBe(500);
  });

  it("passes AppError through untouched", async () => {
    expect(await statusAndBody(conflict("taken"))).toEqual({
      status: 409,
      body: { error: { code: "CONFLICT", message: "taken", details: undefined } },
    });
    expect((await statusAndBody(notFound("Server"))).status).toBe(404);
  });
});
