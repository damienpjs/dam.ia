import { createQdrantClient } from "@/lib/rag/qdrant"
import { getRedis } from "@/lib/rate-limit"
import { COLLECTION_NAME } from "@/constants/rag"

const JSON_NO_STORE_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
}

interface IQdrantAwake {
  points: number
}

interface IRedisAwake {
  reply: string
}

interface IServiceSkipped {
  skipped: string
}

interface IServiceFailed {
  error: string
}

type TQdrantReport = IQdrantAwake | IServiceFailed
type TRedisReport = IRedisAwake | IServiceSkipped | IServiceFailed

interface IKeepaliveReport {
  qdrant: TQdrantReport
  redis: TRedisReport
}

/**
 * Un comptage des points de la collection compte comme une requête pour Qdrant
 * Cloud et ne coûte rien.
 */
async function wakeQdrant(): Promise<TQdrantReport> {
  try {
    const { count } = await createQdrantClient().count(COLLECTION_NAME, { exact: true })
    return { points: count }
  } catch (error) {
    console.error("[cron/keepalive] Qdrant injoignable:", error)
    return { error: "Qdrant unreachable" }
  }
}

/**
 * Un PING compte comme une commande pour Upstash, donc comme du trafic.
 * Sans les variables UPSTASH_*, il n'y a pas de base à garder active.
 */
async function wakeRedis(): Promise<TRedisReport> {
  try {
    const redis = getRedis()
    if (!redis) return { skipped: "Upstash not configured" }

    return { reply: await redis.ping() }
  } catch (error) {
    console.error("[cron/keepalive] Upstash Redis injoignable:", error)
    return { error: "Redis unreachable" }
  }
}

/**
 * GET /api/cron/keepalive
 *
 * Appelée une fois par jour par le cron Vercel déclaré dans vercel.json.
 *
 * Les offres gratuites de Qdrant Cloud et d'Upstash mettent de côté une base
 * restée sans requête : Qdrant suspend le cluster puis le supprime trois
 * semaines plus tard (suspendu le 26 octobre puis le 18 novembre 2026), Upstash
 * archive la base Redis du rate limiting (premier avis reçu le 5 décembre 2026).
 * Le trafic du chat ne suffit pas à les garder actives.
 *
 * Les deux services sont réveillés en parallèle et indépendamment : l'échec de
 * l'un n'empêche pas de réveiller l'autre.
 *
 * Vercel envoie `Authorization: Bearer <CRON_SECRET>`. Tant que CRON_SECRET n'est
 * pas défini, la route refuse tout appel plutôt que d'être ouverte à tous.
 *
 * Réponse: { qdrant, redis } (200, ou 502 si un service ne répond pas),
 * { error: string } (401)
 */
export async function GET(request: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET

  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: JSON_NO_STORE_HEADERS,
    })
  }

  const [qdrant, redis] = await Promise.all([wakeQdrant(), wakeRedis()])
  const report: IKeepaliveReport = { qdrant, redis }

  // Le 502 fait apparaître l'échec dans les logs du cron sur Vercel : c'est le
  // seul signal avant une nouvelle suspension ou un archivage.
  const failed = "error" in qdrant || "error" in redis

  return new Response(JSON.stringify(report), {
    status: failed ? 502 : 200,
    headers: JSON_NO_STORE_HEADERS,
  })
}
