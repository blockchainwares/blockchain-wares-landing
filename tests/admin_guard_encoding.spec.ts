import { request as http_request } from "node:http";
import { expect, test } from "@playwright/test";
import {
  APP_PORT,
  E2E_ADMIN_PASSWORD,
  E2E_EVENTS_API_KEY,
  EVENTS_API_BASE_URL,
  EVENTS_FIXTURE_REQUESTS_URL,
} from "../playwright.config";
import {
  DOCUMENT_SECURITY_HEADERS,
  NOSNIFF_HEADER,
} from "../src/lib/net/security_headers";
import { HARNESS_USER_AGENT } from "./fixtures/events";
import { ADMIN_PATH, LOGIN_PATH, SESSION_COOKIE } from "./support/admin";
import {
  ADMIN_EVENTS_PATH,
  DELETE_CONFIRM_FIELD,
  DELETE_CONFIRM_VALUE,
  delete_path,
  drop_fixture_event,
  edit_path,
  NEW_EVENT_PATH,
  read_fixture_event,
  scoped_event_id,
} from "./support/admin_events";

/**
 * Router Astro dekoduje sciezke do skutku, wiec guard patrzacy na inna postac adresu
 * niz router przepuszcza anonima do panelu. Zadania ida przez `node:http`: `fetch`,
 * przegladarka i APIRequestContext same normalizuja `..` przed wyslaniem.
 */

const ENCODING_LEVELS = [1, 2, 3] as const;
const FORM_TYPE = "application/x-www-form-urlencoded";
/** Przycisk stoi na kazdej stronie panelu poza logowaniem. */
const PANEL_MARKER = "Wyloguj";
const LOGIN_REDIRECT_PREFIX = `${LOGIN_PATH}?redirect=`;

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

interface RawRequest {
  method: "GET" | "POST";
  path: string;
  body?: string;
  cookie?: string;
}

interface FixtureRequests {
  next: number;
  entries: { method: string; path: string; userAgent: string | null }[];
}

function send_raw({
  method,
  path,
  body = "",
  cookie,
}: RawRequest): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = http_request(
      {
        host: "localhost",
        port: APP_PORT,
        method,
        path,
        headers: {
          accept: "text/html",
          ...(cookie === undefined ? {} : { cookie }),
          ...(method === "POST"
            ? {
                "content-type": FORM_TYPE,
                "content-length": Buffer.byteLength(body),
              }
            : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.on("error", reject);
    request.end(method === "POST" ? body : undefined);
  });
}

/** `%61` -> `%2561` -> `%252561`: kazdy poziom koduje sam znak procentu. */
function deepen(encoded: string, levels: number): string {
  return encoded.replaceAll("%", `%${"25".repeat(levels - 1)}`);
}

/** Koduje pierwsza litere kazdego segmentu, na zadana glebokosc. */
function encode_path(path: string, levels: number): string {
  const encoded = path.replace(
    /\/([a-z])/g,
    (_match, letter: string) => `/%${letter.charCodeAt(0).toString(16)}`,
  );
  return deepen(encoded, levels);
}

/** Segment `[id]`, ktory po zdekodowaniu wyprowadza adres poza `/admin`. */
function escaping_ids(id: string, levels: number): string[] {
  return [
    deepen(`${id}%2F..%2F..%2F..%2F..%2Fmarkets`, levels),
    deepen(`${id}%2F%2e%2e%2F%2e%2e%2F%2e%2e%2F%2e%2e%2Fmarkets`, levels),
  ];
}

function path_variants(path: string, id: string): string[] {
  const variants = [path, `/${path}`];

  for (const levels of ENCODING_LEVELS) {
    variants.push(encode_path(path, levels));
    if (path.includes(id)) {
      for (const escaping of escaping_ids(id, levels)) {
        variants.push(path.replace(id, escaping));
        variants.push(
          encode_path(path, levels).replace(
            /\/%[^/]*(?=\/[^/]*$)/,
            `/${escaping}`,
          ),
        );
      }
    }
  }

  return variants;
}

/** Cialo, ktore po ominieciu guardu naprawde zapisuje albo kasuje. */
function mutation_body(id: string): string {
  return new URLSearchParams({
    [DELETE_CONFIRM_FIELD]: DELETE_CONFIRM_VALUE,
    name: `Guard ${id}`,
  }).toString();
}

async function create_fixture_event(id: string): Promise<void> {
  const response = await fetch(`${EVENTS_API_BASE_URL}/events`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": E2E_EVENTS_API_KEY,
      "user-agent": HARNESS_USER_AGENT,
    },
    body: JSON.stringify({ id, name: `Guard ${id}`, topics: [] }),
  });
  expect(response.status).toBe(201);
}

async function read_fixture_requests(since: number): Promise<FixtureRequests> {
  const response = await fetch(
    `${EVENTS_FIXTURE_REQUESTS_URL}?since=${since}`,
    { headers: { "user-agent": HARNESS_USER_AGENT } },
  );
  expect(response.ok).toBe(true);
  return (await response.json()) as FixtureRequests;
}

/** Mutacje aplikacji pod adresem rekordu tego testu; sasiednie workery pisza po swoich. */
async function read_app_mutations(
  since: number,
  id: string,
): Promise<string[]> {
  const { entries } = await read_fixture_requests(since);
  return entries
    .filter(
      (entry) =>
        entry.userAgent !== HARNESS_USER_AGENT &&
        entry.method !== "GET" &&
        entry.path.includes(id),
    )
    .map((entry) => `${entry.method} ${entry.path}`);
}

/** POST na `/new` nie niesie id w adresie, wiec utworzony rekord poznajemy po nazwie. */
async function count_events_named(name: string): Promise<number> {
  const response = await fetch(`${EVENTS_API_BASE_URL}/events`, {
    headers: { "user-agent": HARNESS_USER_AGENT },
  });
  const events = (await response.json()) as { name?: string }[];
  return events.filter((event) => event.name === name).length;
}

async function log_in_raw(): Promise<string> {
  const response = await send_raw({
    method: "POST",
    path: "/api/auth/login",
    body: new URLSearchParams({ password: E2E_ADMIN_PASSWORD }).toString(),
  });
  const cookie = (response.headers["set-cookie"] ?? [])
    .toString()
    .match(new RegExp(`${SESSION_COOKIE}=[^;]+`))?.[0];
  if (cookie === undefined) {
    throw new Error(`Logowanie nie oddalo sesji (${response.status}).`);
  }
  return cookie;
}

const PANEL_ROUTES: { name: string; path: (id: string) => string }[] = [
  { name: "/admin", path: () => ADMIN_PATH },
  { name: "/admin/events", path: () => ADMIN_EVENTS_PATH },
  { name: "/admin/events/new", path: () => NEW_EVENT_PATH },
  { name: "/admin/events/[id]/edit", path: edit_path },
  { name: "/admin/events/[id]/delete", path: delete_path },
];

test.describe("guard panelu wobec zakodowanych adresow", () => {
  let id = "";

  test.beforeEach(async ({}, info) => {
    id = scoped_event_id(`guard-${info.testId.slice(-8)}`);
    await drop_fixture_event(id);
    await create_fixture_event(id);
  });

  test.afterEach(async () => {
    await drop_fixture_event(id);
  });

  for (const route of PANEL_ROUTES) {
    test(`${route.name} bez sesji: zaden wariant nie oddaje panelu ani nie zapisuje`, async () => {
      const since = (await read_fixture_requests(0)).next;
      const breaches: string[] = [];

      for (const path of path_variants(route.path(id), id)) {
        for (const method of ["GET", "POST"] as const) {
          const response = await send_raw({
            method,
            path,
            body: mutation_body(id),
          });
          const location = String(response.headers.location ?? "");
          const sent_to_login =
            response.status === 302 &&
            location.startsWith(LOGIN_REDIRECT_PREFIX);

          if (!sent_to_login || response.body.includes(PANEL_MARKER)) {
            breaches.push(
              `${method} ${path} -> ${response.status} ${location}`,
            );
          }
        }
      }

      expect(breaches).toEqual([]);
      expect(await read_app_mutations(since, id)).toEqual([]);
      expect(await read_fixture_event(id)).not.toBeNull();
      expect(await count_events_named(`Guard ${id}`)).toBe(1);
    });
  }

  test("z sesja panel odpowiada jak dotad, z naglowkami bezpieczenstwa", async () => {
    const cookie = await log_in_raw();

    for (const route of PANEL_ROUTES) {
      const path = route.path(id);
      for (const variant of [path, encode_path(path, 2)]) {
        const response = await send_raw({
          method: "GET",
          path: variant,
          cookie,
        });
        expect(response.status, variant).toBe(200);
        expect(response.body, variant).toContain(PANEL_MARKER);
        expect(response.headers["cache-control"], variant).toBe("no-store");
        for (const { name, value } of [
          ...DOCUMENT_SECURITY_HEADERS,
          NOSNIFF_HEADER,
        ]) {
          expect(
            response.headers[name.toLowerCase()],
            `${variant} ${name}`,
          ).toBe(value);
        }
      }
    }

    const login = await send_raw({ method: "GET", path: LOGIN_PATH, cookie });
    expect(login.status).toBe(302);
    expect(login.headers.location).toBe(ADMIN_PATH);
  });

  test("z sesja POST na strone kasowania usuwa wydarzenie", async () => {
    const response = await send_raw({
      method: "POST",
      path: delete_path(id),
      body: mutation_body(id),
      cookie: await log_in_raw(),
    });

    expect(response.status).toBe(303);
    expect(await read_fixture_event(id)).toBeNull();
  });

  test("bez sesji logowanie i strony publiczne zostaja otwarte", async () => {
    for (const path of [LOGIN_PATH, `${LOGIN_PATH}/`, "/", "/markets"]) {
      const response = await send_raw({ method: "GET", path });
      expect(response.status, path).toBe(200);
      expect(response.headers["x-content-type-options"], path).toBe(
        NOSNIFF_HEADER.value,
      );
    }
  });
});
