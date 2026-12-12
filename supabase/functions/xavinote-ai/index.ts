// XaviNote – klasyfikacja zadań, notatki, poprawki i plan dnia przez Claude.
// Klucz API trzymany jako sekret ANTHROPIC_API_KEY (Supabase → Edge Functions → Secrets).
// Uwierzytelnianie robi sama funkcja (auth.getUser na tokenie z nagłówka Authorization).
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const MODEL = Deno.env.get("XN_MODEL") ?? "claude-haiku-5-5";
const DAILY_LIMIT = Number(Deno.env.get("XN_DAILY_LIMIT") ?? "300");
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const RULES = `- Terminy względne („jutro”, „w piątek”, „za tydzień”, „do końca miesiąca”) zamień na datę liczoną od dziś. „Na już”, „dzisiaj” = dziś. Brak terminu = null.
- urgent = termin w ciągu 2 dni, albo ktoś czeka/blokuje pracę, albo słowa „pilne”, „na już”, „szybko”.
- important = bezpieczeństwo/BHP, pieniądze, umowy, inwestor, odbiory, kary, harmonogram budowy, albo użytkownik mówi że ważne. Drobne sprawy porządkowe = false.
- Pisz po polsku, popraw oczywiste błędy rozpoznawania mowy.`;

function prompt(mode: string, b: any): { text: string; maxTokens: number } {
  const day = `Dzisiaj jest ${b.weekday}, ${b.today}.`;
  const text = String(b.text ?? "").slice(0, 8000);
  if (mode === "tasks") return { maxTokens: 1500, text: `Jesteś asystentem kierownika budowy. ${day}
Zamień poniższą wypowiedź (transkrypcja głosówki, może mieć błędy rozpoznawania mowy) na ZADANIA do zrobienia. Nigdy nie twórz notatek.
Zwróć WYŁĄCZNIE JSON: {"items":[{"title":"krótki tytuł w trybie rozkazującym","details":"kontekst lub pusty","urgent":true/false,"important":true/false,"due":"RRRR-MM-DD lub null","time":"GG:MM lub null","project":"budowa jeśli wymieniona, inaczej null","person":"osoba związana, inaczej null"}]}
Zasady:
- Jedna wypowiedź może zawierać kilka zadań – rozdziel je.
${RULES}
Wypowiedź: „${text}”` };
  if (mode === "note") return { maxTokens: 2000, text: `Jesteś asystentem kierownika budowy. ${day}
Zamień poniższą wypowiedź (transkrypcja głosówki) na JEDNĄ notatkę punktową. Nie twórz zadań.
Zwróć WYŁĄCZNIE JSON: {"title":"krótki tytuł, np. Przejście BHP – klatka B","points":["zwięzłe punkty"],"details":"pusty lub krótki kontekst","project":"budowa jeśli wymieniona, inaczej null"}
Zasady: nic nie gub, każda uwaga to osobny punkt, pomiń słowo „notatka” na początku, popraw oczywiste błędy rozpoznawania mowy, pisz po polsku.
Wypowiedź: „${text}”` };
  if (mode === "fix") return { maxTokens: 1500, text: `${day} Oto pozycja z listy kierownika budowy (JSON):
${JSON.stringify(b.item ?? {}).slice(0, 6000)}
Użytkownik podyktował poprawkę (może mieć błędy rozpoznawania mowy): „${text}”
Zastosuj poprawkę i zwróć WYŁĄCZNIE cały poprawiony obiekt JSON z tymi samymi polami. Zmieniaj tylko to, o co prosi. Terminy względne licz od dziś (RRRR-MM-DD, GG:MM). Jeśli każe coś dopisać – dopisz do details albo do points (dla notatek). Pisz po polsku.` };
  if (mode === "plan") return { maxTokens: 800, text: `Jesteś asystentem kierownika budowy. ${day} Oto otwarte zadania (JSON):
${JSON.stringify(b.items ?? []).slice(0, 20000)}
Zwróć WYŁĄCZNIE JSON: {"text":"krótko po polsku, max 10 linii, bez markdown: 1) 3 najważniejsze rzeczy na dziś w kolejności i jednym zdaniem dlaczego, 2) co jest po terminie, 3) co można przełożyć lub komuś przekazać"}` };
  throw new Error("bad mode");
}

function parseJson(s: string) {
  const a = s.indexOf("{"), z = s.lastIndexOf("}");
  if (a < 0 || z < a) throw new Error("no json");
  return JSON.parse(s.slice(a, z + 1));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return json({ error: "no_key", message: "Brak klucza ANTHROPIC_API_KEY w ustawieniach Supabase." }, 503);

  const url = Deno.env.get("SUPABASE_URL")!;
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "auth" }, 401);
  const { data: u, error: ue } = await admin.auth.getUser(token);
  if (ue || !u?.user) return json({ error: "auth" }, 401);
  const uid = u.user.id;

  let b: any;
  try { b = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const mode = String(b.mode ?? "");
  let p;
  try { p = prompt(mode, b); } catch { return json({ error: "bad_mode" }, 400); }

  const since = new Date(Date.now() - 864e5).toISOString();
  const { count } = await admin.from("xn_ai_log").select("id", { count: "exact", head: true }).eq("user_id", uid).gte("created_at", since);
  if ((count ?? 0) >= DAILY_LIMIT) return json({ error: "rate_limited", message: "Dzienny limit zapytań do AI wyczerpany." }, 429);
  await admin.from("xn_ai_log").insert({ user_id: uid, mode });

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: p.maxTokens, messages: [{ role: "user", content: p.text }] }),
  });
  if (!r.ok) {
    const t = await r.text();
    console.error("anthropic", r.status, t.slice(0, 500));
    return json({ error: r.status === 429 ? "rate_limited" : "upstream", status: r.status }, r.status === 429 ? 429 : 502);
  }
  const out = await r.json();
  const txt = (out.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
  try { return json({ result: parseJson(txt) }); }
  catch { return json({ error: "parse", raw: txt.slice(0, 2000) }, 502); }
});
