import { createQdrantClient } from "@/lib/rag/qdrant"
import { COLLECTION_NAME } from "@/constants/rag"

const JSON_NO_STORE_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
}

/**
 * GET /api/cron/qdrant-keepalive
 *
 * Appelée une fois par jour par le cron Vercel déclaré dans vercel.json.
 *
 * Qdrant Cloud suspend un cluster gratuit resté sans requête, puis le supprime
 * trois semaines plus tard avec ses données. Le trafic du chat ne suffit pas à
 * le garder actif : le cluster a été suspendu le 26 octobre puis le 18 novembre
 * 2026. Un comptage des points de la collection compte comme une requête et ne
 * coûte rien.
 *
 * Vercel envoie `Authorization: Bearer <CRON_SECRET>`. Tant que CRON_SECRET n'est
 * pas défini, la route refuse tout appel plutôt que d'être ouverte à tous.
 *
 * Réponse: { points: number } (200), { error: string } (401 ou 502)
 */
export async function GET(request: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET

  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: JSON_NO_STORE_HEADERS,
    })
  }

  try {
    const { count } = await createQdrantClient().count(COLLECTION_NAME, { exact: true })

    return new Response(JSON.stringify({ points: count }), {
      headers: JSON_NO_STORE_HEADERS,
    })
  } catch (error) {
    // Le 502 fait apparaître l'échec dans les logs du cron sur Vercel : c'est le
    // seul signal avant une nouvelle suspension du cluster.
    console.error("[cron/qdrant-keepalive] Qdrant injoignable:", error)

    return new Response(JSON.stringify({ error: "Qdrant unreachable" }), {
      status: 502,
      headers: JSON_NO_STORE_HEADERS,
    })
  }
}
