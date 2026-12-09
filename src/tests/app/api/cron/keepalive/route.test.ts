import fs from "fs"
import path from "path"
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { GET } from "@/app/api/cron/keepalive/route"
import { createQdrantClient } from "@/lib/rag/qdrant"
import { getRedis } from "@/lib/rate-limit"
import { COLLECTION_NAME } from "@/constants/rag"

vi.mock("@/lib/rag/qdrant", () => ({
  createQdrantClient: vi.fn(),
}))

vi.mock("@/lib/rate-limit", () => ({
  getRedis: vi.fn(),
}))

const ROUTE_PATH = "/api/cron/keepalive"
const SECRET = "test-cron-secret"

interface IVercelCron {
  path: string
  schedule: string
}

interface IVercelConfig {
  crons: IVercelCron[]
}

function buildRequest(authorization?: string): Request {
  return new Request(`http://localhost:3000${ROUTE_PATH}`, {
    headers: authorization ? { authorization } : {},
  })
}

describe("GET /api/cron/keepalive", () => {
  const count = vi.fn()
  const ping = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("CRON_SECRET", SECRET)
    vi.mocked(createQdrantClient).mockReturnValue({ count } as unknown as ReturnType<typeof createQdrantClient>)
    vi.mocked(getRedis).mockReturnValue({ ping } as unknown as ReturnType<typeof getRedis>)
    count.mockResolvedValue({ count: 87 })
    ping.mockResolvedValue("PONG")
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("réveille Qdrant et Redis et renvoie le compte rendu des deux", async () => {
    const response = await GET(buildRequest(`Bearer ${SECRET}`))

    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toBe("application/json")
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(await response.json()).toEqual({ qdrant: { points: 87 }, redis: { reply: "PONG" } })
    expect(count).toHaveBeenCalledWith(COLLECTION_NAME, { exact: true })
    expect(ping).toHaveBeenCalledTimes(1)
  })

  it("refuse un appel sans en-tête Authorization", async () => {
    const response = await GET(buildRequest())

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: "Unauthorized" })
    expect(createQdrantClient).not.toHaveBeenCalled()
    expect(getRedis).not.toHaveBeenCalled()
  })

  it("refuse un appel avec un mauvais secret", async () => {
    const response = await GET(buildRequest("Bearer mauvais-secret"))

    expect(response.status).toBe(401)
    expect(createQdrantClient).not.toHaveBeenCalled()
    expect(getRedis).not.toHaveBeenCalled()
  })

  it("refuse tout appel quand CRON_SECRET n'est pas défini", async () => {
    vi.stubEnv("CRON_SECRET", "")

    // Sans garde, « Bearer » suivi d'un secret vide passerait la comparaison.
    const response = await GET(buildRequest("Bearer "))

    expect(response.status).toBe(401)
    expect(createQdrantClient).not.toHaveBeenCalled()
    expect(getRedis).not.toHaveBeenCalled()
  })

  it("renvoie 502 quand Qdrant ne répond pas, sans priver Redis de son ping", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    count.mockRejectedValue(new Error("cluster suspended"))

    const response = await GET(buildRequest(`Bearer ${SECRET}`))

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ qdrant: { error: "Qdrant unreachable" }, redis: { reply: "PONG" } })
    expect(ping).toHaveBeenCalledTimes(1)
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it("renvoie 502 quand le client Qdrant ne peut pas être créé", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.mocked(createQdrantClient).mockImplementation(() => {
      throw new Error("QDRANT_URL is not defined")
    })

    const response = await GET(buildRequest(`Bearer ${SECRET}`))

    expect(response.status).toBe(502)
    expect((await response.json()).qdrant).toEqual({ error: "Qdrant unreachable" })
    consoleError.mockRestore()
  })

  it("renvoie 502 quand Redis ne répond pas, sans priver Qdrant de sa requête", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    ping.mockRejectedValue(new Error("database archived"))

    const response = await GET(buildRequest(`Bearer ${SECRET}`))

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ qdrant: { points: 87 }, redis: { error: "Redis unreachable" } })
    expect(count).toHaveBeenCalledTimes(1)
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it("renvoie 502 quand le client Redis ne peut pas être créé", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.mocked(getRedis).mockImplementation(() => {
      throw new Error("invalid Upstash URL")
    })

    const response = await GET(buildRequest(`Bearer ${SECRET}`))

    expect(response.status).toBe(502)
    expect((await response.json()).redis).toEqual({ error: "Redis unreachable" })
    consoleError.mockRestore()
  })

  it("saute Redis sans échouer quand Upstash n'est pas configuré", async () => {
    vi.mocked(getRedis).mockReturnValue(null)

    const response = await GET(buildRequest(`Bearer ${SECRET}`))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ qdrant: { points: 87 }, redis: { skipped: "Upstash not configured" } })
  })
})

describe("vercel.json", () => {
  // Si une route est renommée sans mettre à jour vercel.json, le cron tombe en 404
  // sans bruit et les bases finissent de nouveau suspendues ou archivées.
  const config = JSON.parse(fs.readFileSync(path.join(process.cwd(), "vercel.json"), "utf-8")) as IVercelConfig
  const cron = config.crons.find((entry) => entry.path === ROUTE_PATH)

  it("planifie la route keepalive", () => {
    expect(cron).toBeDefined()
  })

  it("ne planifie que des routes qui existent", () => {
    for (const entry of config.crons) {
      expect(fs.existsSync(path.join(process.cwd(), "src/app", entry.path, "route.ts"))).toBe(true)
    }
  })

  it("l'appelle une fois par jour, le maximum permis par l'offre Hobby", () => {
    expect(cron?.schedule).toMatch(/^\d{1,2} \d{1,2} \* \* \*$/)
  })
})
