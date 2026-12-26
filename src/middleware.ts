import { defineMiddleware } from "astro:middleware";
import type { APIContext } from "astro";
import { SESSION_COOKIE_NAME, verify_session_token } from "./lib/auth";
import { get_auth_config } from "./lib/env";
import {
  DOCUMENT_SECURITY_HEADERS,
  NOSNIFF_HEADER,
} from "./lib/net/security_headers";

const LOGIN_PATH = "/admin/login";
const ADMIN_ROOT = "/admin";
const API_ADMIN_ROOT = "/api/admin";

const UNAUTHORIZED_BODY = JSON.stringify({ error: "Unauthorized." });

let auth_config_warned = false;

export const onRequest = defineMiddleware(async (context, next) => {
  const url = new URL(context.request.url);
  const panel_paths = find_panel_paths(context, url);

  context.locals.isAuthenticated = has_valid_session(context);

  const blocked = guard(context, url, panel_paths);
  const response = blocked ?? (await next());
  return apply_response_policy(response, panel_paths);
});

/**
 * Router dekoduje adres do skutku, wiec jedna postac sciezki nie wystarcza: liczy sie
 * kazda, a `routePattern` mowi, co naprawde sie wykona. Pusta lista = strona publiczna.
 */
function find_panel_paths(context: APIContext, url: URL): string[] {
  return [
    context.routePattern.toLowerCase(),
    ...path_forms(url.pathname),
    ...path_forms(context.url.pathname),
  ].filter(
    (path) => is_within(path, ADMIN_ROOT) || is_within(path, API_ADMIN_ROOT),
  );
}

/** Kazdy poziom dekodowania w dwoch postaciach: doslownej i z rozwinietym `..`. */
function path_forms(pathname: string): string[] {
  const forms: string[] = [];
  let current = pathname;

  for (;;) {
    forms.push(normalize_path(current), normalize_path(resolve_dots(current)));
    const decoded = safe_decode(current);
    if (decoded === current) return forms;
    current = decoded;
  }
}

/** Bez tego `/Admin/` czy `//admin` omijaja porownanie prefiksu. */
function normalize_path(pathname: string): string {
  const collapsed = pathname.replace(/\/{2,}/g, "/").toLowerCase();
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

/** Sklejone z originem, nie podane jako adres wzgledny: `//admin/x` byloby hostem. */
function resolve_dots(pathname: string): string {
  try {
    return new URL(`http://normalize.local${pathname}`).pathname;
  } catch {
    return pathname;
  }
}

function safe_decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function is_within(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/** Wystarczy jedna postac wskazujaca panel; logowanie musza potwierdzic wszystkie. */
function guard(
  context: APIContext,
  url: URL,
  panel_paths: string[],
): Response | null {
  const authenticated = context.locals.isAuthenticated;

  if (panel_paths.length === 0) {
    return null;
  }

  if (panel_paths.some((path) => is_within(path, API_ADMIN_ROOT))) {
    return authenticated ? null : unauthorized();
  }

  if (panel_paths.every((path) => path === LOGIN_PATH)) {
    return authenticated ? context.redirect(ADMIN_ROOT, 302) : null;
  }

  if (authenticated) {
    return null;
  }

  const target = encodeURIComponent(`${url.pathname}${url.search}`);
  return context.redirect(`${LOGIN_PATH}?redirect=${target}`, 302);
}

function unauthorized(): Response {
  return new Response(UNAUTHORIZED_BODY, {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function has_valid_session(context: APIContext): boolean {
  const token = context.cookies.get(SESSION_COOKIE_NAME)?.value ?? null;
  if (token === null || token.length === 0) {
    return false;
  }
  try {
    return verify_session_token(token, get_auth_config().auth_secret);
  } catch (error) {
    // Brakujacy/za krotki AUTH_SECRET nie moze wywalic landingu - to samo co brak sesji.
    warn_auth_config_once(error);
    return false;
  }
}

/**
 * Bez ostrzezenia zla konfiguracja wyglada dla admina jak zle haslo: middleware
 * oddaje ciche 401, wiec galaz 500 "misconfigured" w route'ach nigdy nie startuje.
 * Raz na proces, bez wartosci sekretu.
 */
function warn_auth_config_once(error: unknown): void {
  if (auth_config_warned) {
    return;
  }
  auth_config_warned = true;
  const reason = error instanceof Error ? error.message : "unknown error";
  console.warn(
    `[middleware] auth config rejected, sessions disabled: ${reason}`,
  );
}

function apply_response_policy(
  response: Response,
  panel_paths: string[],
): Response {
  add_security_headers(response);
  add_no_store(response, panel_paths);
  return response;
}

/**
 * Meta http-equiv w AdminLayout jest ignorowany przez przegladarki i proxy, wiec
 * shell panelu oraz redirecty na login moglyby wyladowac w cache posrednim.
 * Endpointy /api ustawiaja naglowek same - istniejacej wartosci nie nadpisujemy.
 */
function add_no_store(response: Response, panel_paths: string[]): void {
  if (panel_paths.length === 0 || response.headers.has("Cache-Control")) {
    return;
  }
  response.headers.set("Cache-Control", "no-store");
}

/**
 * Nosniff idzie bez warunku — allowlista typow gubila kazdy nowy endpoint, ktory nie
 * byl HTML-em ani JSON-em. Reszta polityki tylko na dokumencie.
 */
function add_security_headers(response: Response): void {
  response.headers.set(NOSNIFF_HEADER.name, NOSNIFF_HEADER.value);

  const content_type =
    response.headers.get("Content-Type")?.toLowerCase() ?? "";
  if (!content_type.includes("text/html")) {
    return;
  }

  for (const { name, value } of DOCUMENT_SECURITY_HEADERS) {
    response.headers.set(name, value);
  }
}
