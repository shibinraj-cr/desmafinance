/**
 * An in-memory stand-in for the Prisma client, just enough for the DESMA LEARN
 * hand-off and the senders it guards: where-filters (equality, in, not, has,
 * lt/lte/gte, OR, AND, NOT, a relation filter with `is`, `mode: "insensitive"`), orderBy,
 * select/include of the relations used, increment, unique constraints, upsert,
 * groupBy with _max, and an interactive $transaction (run directly: these tests
 * are single-threaded).
 *
 * Not a general Prisma emulator. Every table is reachable by name; a table
 * nobody seeded is simply empty (so `appSetting.findUnique` answers null).
 */
import { Prisma } from "@prisma/client";

type Row = Record<string, unknown> & { id: string };
type Where = Record<string, unknown>;

const PK: Record<string, string> = { desmaLearnEvent: "idempotencyKey" };

const UNIQUES: Record<string, string[][]> = {
  lead: [["externalKey"]],
  desmaLearnLearner: [["leadId"]],
  desmaLearnEvent: [["idempotencyKey"]],
  desmaLearnWithdrawal: [["idempotencyKey"]],
  crmWebhookDelivery: [["dedupeKey"]],
  leadPulseSource: [["code"]],
  waConversation: [["phoneE164"]],
  waMessage: [["providerMessageId"]],
};

// relation → [model, local key, foreign key, many]
const RELATIONS: Record<string, Record<string, [string, string, string, boolean]>> = {
  desmaLearnLearner: {
    lead: ["lead", "leadId", "id", false],
    withdrawals: ["desmaLearnWithdrawal", "id", "learnerId", true],
  },
  lead: {
    desmaLearn: ["desmaLearnLearner", "id", "leadId", false],
    status: ["crmLeadStatus", "statusId", "id", false],
  },
  desmaLearnWithdrawal: { learner: ["desmaLearnLearner", "learnerId", "id", false] },
  waMessage: { conversation: ["waConversation", "conversationId", "id", false] },
};

const DEFAULTS: Record<string, () => Record<string, unknown>> = {
  lead: () => ({
    email: null,
    emailKey: null,
    phone: null,
    phoneE164: null,
    altPhone: null,
    altPhoneE164: null,
    externalKey: null,
    sourceId: null,
    assignedToId: null,
    whatsappOptedOutAt: null,
    whatsappUndeliverableAt: null,
    emailOptedOutAt: null,
  }),
  desmaLearnLearner: () => ({
    leadId: null,
    lastSequence: 0,
    channels: [],
    stoppedChannels: [],
    heldChannels: [],
    deniedChannels: [],
    stoppedHereAt: null,
    name: null,
    phoneE164: null,
    email: null,
    emailKey: null,
    sharedPhoneE164: null,
    sharedEmailKey: null,
    purposes: [],
    ageBasis: null,
    parentVerifier: null,
    parentVerifiedAt: null,
    noticeVersion: null,
    noticeLanguage: null,
    consentedAt: null,
    withdrawnAt: null,
    consent: null,
    coverage: null,
    track: null,
    destination: null,
    yearOfStudy: null,
    requestedFrom: null,
    refusedAt: null,
  }),
  crmWebhookDelivery: () => ({
    status: "pending",
    attempts: 0,
    maxAttempts: 3,
    nextAttemptAt: null,
    lastAttemptAt: null,
    deliveredAt: null,
    responseBody: null,
  }),
  waConversation: () => ({
    leadId: null,
    assignedToId: null,
    status: "open",
    unreadCount: 0,
    lastMessageAt: null,
    lastInboundAt: null,
    sessionExpiresAt: null,
  }),
  desmaLearnEvent: () => ({ reportedChannels: [] }),
  desmaLearnWithdrawal: () => ({
    status: "pending",
    attempts: 0,
    nextAttemptAt: new Date(0),
    lastAttemptAt: null,
    lastError: null,
    sentAt: null,
    result: null,
    requestedById: null,
    leadId: null,
  }),
};

function cmp(a: unknown, b: unknown): number {
  const av = a instanceof Date ? a.getTime() : a;
  const bv = b instanceof Date ? b.getTime() : b;
  if (av === bv) return 0;
  if (av === null || av === undefined) return -1;
  if (bv === null || bv === undefined) return 1;
  return (av as number) < (bv as number) ? -1 : 1;
}
function eq(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return (a ?? null) === (b ?? null);
}

export type FakeRow = Row;

/** What a test touches directly; the models themselves are reached through the Prisma calls under test. */
export type FakeDb = {
  _tables: Record<string, Row[]>;
  /** The keys of every advisory lock taken. */
  _locks: string[];
  _reset: () => void;
  /** Insert a row as a test fixture (defaults applied, uniques not checked). */
  seed: (name: string, data: Record<string, unknown>) => Row;
};

export function createDesmaLearnDb() {
  let tables: Record<string, Row[]> = {};
  const locks: string[] = [];
  let seq = 0;
  let clock = Date.UTC(2026, 0, 1);
  const t = (m: string) => (tables[m] ??= []);

  function matches(model: string, row: Row, where: Where | undefined): boolean {
    if (!where) return true;
    for (const [k, cond] of Object.entries(where)) {
      if (cond === undefined) continue;
      if (k === "OR") {
        if (!(cond as Where[]).some((w) => matches(model, row, w))) return false;
        continue;
      }
      if (k === "AND") {
        if (!(cond as Where[]).every((w) => matches(model, row, w))) return false;
        continue;
      }
      if (k === "NOT") {
        const list = Array.isArray(cond) ? (cond as Where[]) : [cond as Where];
        if (list.some((w) => matches(model, row, w))) return false;
        continue;
      }
      const rel = RELATIONS[model]?.[k];
      if (rel) {
        const [rm, lk, fk] = rel;
        const target = t(rm).find((r) => eq(r[fk], row[lk])) ?? null;
        const c = cond as Where | null;
        const inner = c && typeof c === "object" && "is" in c ? (c.is as Where | null) : c;
        if (inner === null) {
          if (target) return false;
          continue;
        }
        if (!target || !matches(rm, target, inner)) return false;
        continue;
      }
      const v = row[k];
      if (cond === null || typeof cond !== "object" || cond instanceof Date) {
        if (!eq(v, cond)) return false;
        continue;
      }
      const c = cond as Record<string, unknown>;
      const insensitive = c.mode === "insensitive";
      const norm = (x: unknown) => (insensitive && typeof x === "string" ? x.toLowerCase() : x);
      if ("in" in c && !(c.in as unknown[]).some((x) => eq(v, x))) return false;
      if ("not" in c && eq(v, c.not)) return false;
      if ("lt" in c && !(v !== null && v !== undefined && cmp(v, c.lt) < 0)) return false;
      if ("lte" in c && !(v !== null && v !== undefined && cmp(v, c.lte) <= 0)) return false;
      if ("gt" in c && !(v !== null && v !== undefined && cmp(v, c.gt) > 0)) return false;
      if ("gte" in c && !(v !== null && v !== undefined && cmp(v, c.gte) >= 0)) return false;
      if ("equals" in c && !eq(norm(v), norm(c.equals))) return false;
      if ("has" in c && !(Array.isArray(v) && v.includes(c.has))) return false;
    }
    return true;
  }

  function project(model: string, row: Row, args: { select?: Where; include?: Where } = {}): Row {
    const out: Row = { ...row };
    for (const [k, v] of Object.entries(out)) if (Array.isArray(v)) out[k] = [...v];
    const rels = { ...(args.include ?? {}), ...(args.select ?? {}) };
    for (const [k, spec] of Object.entries(rels)) {
      const rel = RELATIONS[model]?.[k];
      if (!rel || !spec) continue;
      const [rm, lk, fk, many] = rel;
      const sub = typeof spec === "object" ? (spec as { where?: Where; select?: Where; orderBy?: unknown; take?: number }) : {};
      if (many) {
        out[k] = sort(t(rm).filter((r) => eq(r[fk], row[lk]) && matches(rm, r, sub.where)), sub.orderBy)
          .slice(0, sub.take)
          .map((r) => project(rm, r, sub));
      } else {
        const hit = t(rm).find((r) => eq(r[fk], row[lk]));
        out[k] = hit ? project(rm, hit, sub) : null;
      }
    }
    return out;
  }

  function sort(rows: Row[], orderBy: unknown): Row[] {
    const keys = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []) as Array<Record<string, "asc" | "desc">>;
    return [...rows].sort((a, b) => {
      for (const o of keys) {
        const [k, dir] = Object.entries(o)[0];
        const c = cmp(a[k], b[k]);
        if (c) return dir === "desc" ? -c : c;
      }
      return 0;
    });
  }

  function violates(model: string, row: Row, ignore?: Row): boolean {
    for (const keys of UNIQUES[model] ?? []) {
      if (keys.some((k) => row[k] === null || row[k] === undefined)) continue;
      if (t(model).some((r) => r !== ignore && keys.every((k) => eq(r[k], row[k])))) return true;
    }
    return false;
  }
  const p2002 = () => new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "fake" });

  function applyData(row: Row, data: Record<string, unknown>) {
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) && "increment" in (v as object)) {
        row[k] = ((row[k] as number) ?? 0) + (v as { increment: number }).increment;
      } else if (v !== undefined) row[k] = Array.isArray(v) ? [...v] : v;
    }
    row.updatedAt = new Date();
  }

  function newRow(name: string, data: Record<string, unknown>): Row {
    // Each row a millisecond later than the last, so "oldest first" is stable.
    const createdAt = new Date(clock++);
    const row = { createdAt, updatedAt: createdAt, ...(DEFAULTS[name]?.() ?? {}), ...data } as unknown as Row;
    const pk = PK[name];
    if (!row.id) row.id = pk && typeof row[pk] === "string" ? (row[pk] as string) : `${name}-${++seq}`;
    for (const [k, v] of Object.entries(row)) if (Array.isArray(v)) row[k] = [...v];
    return row;
  }

  function model(name: string) {
    const api = {
      findUnique: async (a: { where: Where; select?: Where; include?: Where }) => {
        const r = t(name).find((x) => matches(name, x, a.where));
        return r ? project(name, r, a) : null;
      },
      findUniqueOrThrow: async (a: { where: Where; select?: Where; include?: Where }) => {
        const r = t(name).find((x) => matches(name, x, a.where));
        if (!r) throw new Error(`${name} not found`);
        return project(name, r, a);
      },
      findFirst: async (a: { where?: Where; orderBy?: unknown; select?: Where; include?: Where } = {}) => {
        const r = sort(t(name).filter((x) => matches(name, x, a.where)), a.orderBy)[0];
        return r ? project(name, r, a) : null;
      },
      findMany: async (a: { where?: Where; orderBy?: unknown; take?: number; select?: Where; include?: Where; distinct?: unknown } = {}) =>
        sort(t(name).filter((x) => matches(name, x, a.where)), a.orderBy)
          .slice(0, a.take)
          .map((r) => project(name, r, a)),
      count: async (a: { where?: Where } = {}) => t(name).filter((x) => matches(name, x, a.where)).length,
      create: async (a: { data: Record<string, unknown>; select?: Where }) => {
        const row = newRow(name, a.data);
        if (violates(name, row)) throw p2002();
        t(name).push(row);
        return project(name, row, a);
      },
      createMany: async (a: { data: Array<Record<string, unknown>>; skipDuplicates?: boolean }) => {
        let count = 0;
        for (const d of a.data) {
          const row = newRow(name, d);
          if (violates(name, row)) {
            if (a.skipDuplicates) continue;
            throw p2002();
          }
          t(name).push(row);
          count++;
        }
        return { count };
      },
      update: async (a: { where: Where; data: Record<string, unknown>; select?: Where }) => {
        const r = t(name).find((x) => matches(name, x, a.where));
        if (!r) throw new Error(`${name} not found for update`);
        const next = { ...r };
        applyData(next, a.data);
        if (violates(name, next, r)) throw p2002();
        Object.assign(r, next);
        return project(name, r, a);
      },
      updateMany: async (a: { where: Where; data: Record<string, unknown> }) => {
        const rows = t(name).filter((x) => matches(name, x, a.where));
        rows.forEach((r) => applyData(r, a.data));
        return { count: rows.length };
      },
      upsert: async (a: { where: Where; create: Record<string, unknown>; update: Record<string, unknown>; select?: Where; include?: Where }) => {
        const r = t(name).find((x) => matches(name, x, a.where));
        if (r) return api.update({ where: { id: r.id }, data: a.update, select: a.select });
        return api.create({ data: a.create, select: a.select });
      },
      groupBy: async (a: { by: string[]; where?: Where; _max?: Record<string, boolean> }) => {
        const groups = new Map<string, Row[]>();
        for (const r of t(name).filter((x) => matches(name, x, a.where))) {
          const key = JSON.stringify(a.by.map((k) => r[k]));
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key)!.push(r);
        }
        return [...groups.values()].map((rs) => {
          const out: Record<string, unknown> = {};
          for (const k of a.by) out[k] = rs[0][k];
          if (a._max) {
            out._max = Object.fromEntries(
              Object.keys(a._max).map((k) => [k, rs.reduce<unknown>((m, r) => (m === null || cmp(r[k], m) > 0 ? r[k] : m), null)]),
            );
          }
          return out;
        });
      },
      deleteMany: async (a: { where?: Where } = {}) => {
        const keep = t(name).filter((x) => !matches(name, x, a.where));
        const n = t(name).length - keep.length;
        tables[name] = keep;
        return { count: n };
      },
    };
    return api;
  }

  const models: Record<string, ReturnType<typeof model>> = {};
  const base: Record<string, unknown> = {
    get _tables() {
      return tables;
    },
    _locks: locks,
    _reset: () => {
      tables = {};
      locks.length = 0;
    },
    seed: (name: string, data: Record<string, unknown>) => {
      const row = newRow(name, data);
      t(name).push(row);
      return row;
    },
    // Interactive transactions run directly; an array of operations is awaited.
    $transaction: async (arg: unknown) =>
      typeof arg === "function" ? (arg as (tx: unknown) => Promise<unknown>)(client) : Promise.all(arg as Promise<unknown>[]),
    // The advisory lock: recorded, so a test can see it was taken.
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join("?").includes("pg_advisory_xact_lock")) locks.push(String(values[0]));
      return 1;
    },
    $queryRaw: async () => [],
  };
  const client: Record<string, unknown> = new Proxy(base, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (typeof prop !== "string" || prop === "then") return undefined;
      return (models[prop] ??= model(prop));
    },
  });
  return client as unknown as FakeDb;
}

/** A table's rows, for assertions. */
export function rows(db: FakeDb, name: string): Row[] {
  return db._tables[name] ?? [];
}
