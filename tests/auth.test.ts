import { beforeEach, describe, expect, test } from "bun:test";
import { api, createBuyer, resetDb } from "./helpers";

beforeEach(resetDb);

describe("auth", () => {
  test("register → login → me", async () => {
    const reg = await api("POST", "/auth/register", {
      body: { email: "  Budi@Example.COM ", name: "Budi", password: "secret123" },
    });
    expect(reg.status).toBe(201);
    expect(reg.body.user).toMatchObject({ email: "budi@example.com", role: "BUYER" });
    expect(reg.body.user.passwordHash).toBeUndefined();

    const login = await api("POST", "/auth/login", {
      body: { email: "budi@example.com", password: "secret123" },
    });
    expect(login.status).toBe(200);

    const me = await api("GET", "/auth/me", { token: login.body.token });
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(reg.body.user.id);
  });

  test("public registration can never create an ORGANIZER", async () => {
    const reg = await api("POST", "/auth/register", {
      body: { email: "sneaky@example.com", name: "S", password: "secret123", role: "ORGANIZER" },
    });
    expect(reg.status).toBe(201);
    expect(reg.body.user.role).toBe("BUYER");
  });

  test("duplicate email (any case) → 409 EMAIL_TAKEN", async () => {
    const body = { email: "dup@example.com", name: "D", password: "secret123" };
    expect((await api("POST", "/auth/register", { body })).status).toBe(201);
    const again = await api("POST", "/auth/register", {
      body: { ...body, email: "DUP@example.com" },
    });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("EMAIL_TAKEN");
  });

  test("wrong password and unknown email get the same 401", async () => {
    await api("POST", "/auth/register", {
      body: { email: "a@example.com", name: "A", password: "secret123" },
    });
    const wrong = await api("POST", "/auth/login", {
      body: { email: "a@example.com", password: "nope-nope" },
    });
    const unknown = await api("POST", "/auth/login", {
      body: { email: "ghost@example.com", password: "nope-nope" },
    });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
  });

  test("missing or tampered token → 401", async () => {
    const buyer = await createBuyer();
    expect((await api("GET", "/auth/me")).status).toBe(401);
    expect((await api("GET", "/auth/me", { token: `${buyer.token}x` })).status).toBe(401);
  });

  test("invalid body and malformed JSON → 400", async () => {
    const bad = await api("POST", "/auth/register", { body: { email: "nope", password: "1" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("VALIDATION_ERROR");
    expect((await api("POST", "/auth/register", { raw: "{oops" })).status).toBe(400);
  });
});
