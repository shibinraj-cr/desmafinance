/**
 * Sign-in for the marketing agency portal (/agency). Separate from DesGro's own
 * sign-in on purpose: this cookie means nothing to any DesGro page or API.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import bcrypt from "bcryptjs";
import { prisma } from "./prisma";

export const AGENCY_COOKIE = "desgro_agency";
export const AGENCY_SESSION_SECONDS = 7 * 24 * 3600;
const MAX_FAILS = 10;
const LOCK_MS = 15 * 60_000;
// Compared when the username is unknown, so the answer takes as long either way.
const DUMMY_HASH = bcrypt.hashSync("agency-timing-guard", 12);

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** 16 characters with no look-alikes (0/O, 1/l/I), in groups of four. */
export function generateAgencyPassword(): string {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  return Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => chars[randomInt(chars.length)]).join("")).join("-");
}

export const hashAgencyPassword = (password: string) => bcrypt.hash(password, 12);

/** A session token, or null. The caller says the same thing for every failure. */
export async function agencySignIn(username: string, password: string, now = new Date()): Promise<string | null> {
  const login = await prisma.agencyLogin.findUnique({ where: { username: username.trim().toLowerCase() } });
  const matches = await bcrypt.compare(password, login?.passwordHash ?? DUMMY_HASH);
  if (!login || !login.active) return null;
  if (login.lockedUntil && login.lockedUntil > now) return null;
  if (!matches) {
    const { failedCount } = await prisma.agencyLogin.update({
      where: { id: login.id },
      data: { failedCount: { increment: 1 } },
      select: { failedCount: true },
    });
    if (failedCount >= MAX_FAILS) {
      await prisma.agencyLogin.update({ where: { id: login.id }, data: { failedCount: 0, lockedUntil: new Date(now.getTime() + LOCK_MS) } });
    }
    return null;
  }
  const token = randomBytes(32).toString("base64url");
  await prisma.$transaction([
    prisma.agencySession.deleteMany({ where: { loginId: login.id, expiresAt: { lt: now } } }),
    prisma.agencySession.create({
      data: { tokenHash: hashToken(token), loginId: login.id, expiresAt: new Date(now.getTime() + AGENCY_SESSION_SECONDS * 1000) },
    }),
    prisma.agencyLogin.update({ where: { id: login.id }, data: { failedCount: 0, lockedUntil: null, lastLoginAt: now } }),
  ]);
  return token;
}

/** Who this cookie belongs to. Checked on every page load, so switching a login off works at once. */
export async function resolveAgencySession(token: string | undefined, now = new Date()): Promise<{ id: string; name: string } | null> {
  if (!token) return null;
  const s = await prisma.agencySession.findUnique({
    where: { tokenHash: hashToken(token) },
    select: { expiresAt: true, login: { select: { id: true, name: true, active: true } } },
  });
  if (!s || s.expiresAt <= now || !s.login.active) return null;
  return { id: s.login.id, name: s.login.name };
}

export async function agencySignOut(token: string | undefined): Promise<void> {
  if (token) await prisma.agencySession.deleteMany({ where: { tokenHash: hashToken(token) } });
}
